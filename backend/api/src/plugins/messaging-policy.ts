import { z } from 'zod';

import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess } from '../access-control/require-access.js';
import { auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { ConsentService, DrizzleMessagingPolicyRepository, MANUAL_ORIGINS, MessagingError, MetaTemplateCatalog, TemplatesService } from '../messaging-policy/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { documentBody, semFiltros } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction, AccessResource } from '../access-control/access.types.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { ConsentEvent, ConsentSubject, ConsentTarget, MessagingBackend, MessagingConsentRepository, MessagingTemplatesRepository, RecordConsentInput, RecordContext, TemplateCatalogPort } from '../messaging-policy/index.js';

/**
 * F7-A3 (REQ-F7-007, 008 e 009; ADR-0010 §3.4): consentimento e modelos de mensagem.
 *
 *   GET|POST /api/messaging/contacts/:id/consents    conversas: ver | editar     quem já escreveu
 *   GET|POST /api/messaging/parties/:id/consents     clientes: ver | editar      cliente que nunca escreveu (cobrança)
 *   GET      /api/messaging/templates                conversas: ver
 *   POST     /api/messaging/templates/sync           configurações: editar       lê da Meta; não cria modelo
 *
 * Nenhuma rota envia mensagem. Junção: `app.ts` chama `registerMessagingPolicyRoutes(app, messagingPolicy)` depois de
 * `registerAccessControl`. Quem envia usa `MessagingPolicyService.canSend`.
 */
export type MessagingPolicyPluginDependencies = {
  /** Padrão: Postgres (`app.database`). */
  backend?: MessagingBackend<unknown, MessagingConsentRepository<unknown> & MessagingTemplatesRepository<unknown>>;
  /** Padrão: Graph API com a conexão da empresa. */
  catalog?: TemplateCatalogPort;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const recordBody = z.object({
  action: z.enum(['concedido', 'revogado']),
  // Sem dizer mais nada, revogar tira tudo; conceder precisa dizer o quê e como.
  purpose: z.enum(['utilidade', 'marketing', 'todas']).optional(),
  origin: z.enum(MANUAL_ORIGINS).optional(),
  noticeText: z.string().trim().max(2000).optional(),
  evidenceMessageId: z.string().toLowerCase().regex(UUID).optional(),
  occurredAt: z.string().datetime({ offset: true }).optional(),
}).strict().refine((body) => body.action === 'revogado' || (body.purpose !== undefined && body.origin !== undefined), { message: 'Informe a finalidade e a origem do consentimento.' });

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${status}: ${description}`, type: 'object', required: ['success', 'error'],
    properties: {
      success: { type: 'boolean', enum: [false] }, data: { nullable: true },
      error: { type: 'object', required: ['code', 'message'], additionalProperties: true, properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } } },
      requestId: { type: 'string' }, timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Corpo fora do formato');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite a ação');
const E404 = errorEnvelope(404, ['MESSAGING_CONTACT_NOT_FOUND'], 'Inexistente, de outra empresa ou fora do "só os seus" (a mesma resposta)');
const base = { tags: ['Mensagens'], security: [{ bearerAuth: [] }] } as const;
const params = { type: 'object', properties: { id: { type: 'string' } } } as const;
const VIEW = 'Devolve { status: { utilidade, marketing } (concedido | revogado | sem_registro, com a data do pedido de parar), dunningOptOut (saiu da régua de cobrança), window (24 h desde a última mensagem do cliente '
  + 'no WhatsApp: open, closesAt), events (até 100, do mais novo: ação, finalidade, origem, texto mostrado, quando e por quem) e hasMore }. O bloqueio vale para a pessoa em qualquer telefone, BSUID ou contato juntado.';
const RECORD = 'Corpo { action: concedido | revogado, purpose: utilidade | marketing | todas, origin: mensagem | presencial | telefone | formulario | email | outro, noticeText (o texto mostrado à pessoa; obrigatório para conceder), '
  + 'evidenceMessageId?, occurredAt? }. Para revogar basta { action: "revogado" }. Idempotency-Key opcional (8 a 200 caracteres). Nada é apagado: cada registro vira um evento.';
const schemas = {
  view: { ...base, params, summary: 'Consentimento de mensagens da pessoa', description: VIEW, response: { 200: ok('Consentimento'), 401: E401, 403: E403, 404: E404 } },
  record: {
    ...base, params, summary: 'Registra ou revoga o consentimento de mensagens', description: RECORD, ...documentBody(recordBody),
    response: {
      200: ok('Repetição da mesma chave: { event, replayed: true, status }'), 201: ok('{ event, replayed: false, status }'), 400: E400, 401: E401, 403: E403, 404: E404,
      409: errorEnvelope(409, ['MESSAGING_CONSENT_KEY_REUSED'], 'Chave usada em outro registro'),
      422: errorEnvelope(422, ['MESSAGING_CONSENT_NOTICE_REQUIRED', 'MESSAGING_CONSENT_INVALID', 'MESSAGING_PHONE_REQUIRED'], 'Falta o texto mostrado, a data ou a prova não confere, ou o cadastro está sem telefone'),
    },
  },
  templates: { ...base, summary: 'Modelos de mensagem da empresa', description: 'Situação informada pela Meta na última sincronização. usable: aprovado e com tudo o que o envio sabe preencher.', response: { 200: ok('{ items, lastSyncedAt }'), 401: E401, 403: E403 } },
  sync: {
    ...base, summary: 'Atualiza os modelos de mensagem a partir da Meta', description: 'Usa a conexão da própria empresa. Modelo que sumiu da Meta fica como REMOVIDO. Criar modelo é no painel da Meta.',
    response: {
      200: ok('{ total, approved, removed }'), 401: E401, 403: E403, 409: errorEnvelope(409, ['MESSAGING_CONNECTION_REQUIRED'], 'WhatsApp da empresa não conectado'),
      502: errorEnvelope(502, ['MESSAGING_TEMPLATE_SYNC_FAILED'], 'A Meta não respondeu como esperado; nada mudou'),
    },
  },
} as const;

type Permission = 'workspace:data:read' | 'workspace:data:write';

function sessionOf(request: FastifyRequest, permission: Permission) {
  const actor = requireAuthentication(request);
  const { tenantId, companyId } = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { tenantId, companyId, scope: 'company' });
  return { actorId: actor.id, scope: { tenantId, companyId } };
}

const accessFirst = (resource: AccessResource, action: AccessAction, permission: Permission) => async (request: FastifyRequest): Promise<void> => {
  sessionOf(request, permission);
  await requireAccess(request, { resource, action });
};

export async function registerMessagingPolicyRoutes(app: FastifyInstance, dependencies: MessagingPolicyPluginDependencies = {}): Promise<void> {
  const backend: NonNullable<MessagingPolicyPluginDependencies['backend']> = dependencies.backend ?? {
    repository: new DrizzleMessagingPolicyRepository(), transaction: (scope, work) => app.database.withTenantScope(scope, work),
  };
  const catalog = dependencies.catalog ?? new MetaTemplateCatalog({
    connections: { resolveRuntimeCredentialSet: async (scope, providerId) => app.integrationConnections.resolveRuntimeCredentialSet(scope, providerId) },
  });
  const consents = new ConsentService<unknown>(backend);
  const templates = new TemplatesService<unknown>(backend, catalog);
  const sink = auditSinkOf(app);

  /** Quem vê o quê: com "só os seus", o contato precisa ter conversa atribuída a quem pede; o cadastro, ser dele. */
  const authorizer = async (request: FastifyRequest, resource: 'inbox' | 'customers', action: AccessAction) => {
    const access = await app.access.forRequest(request);
    const actorId = request.actor?.id ?? '';
    return (subject: ConsentSubject) => (resource === 'inbox' ? subject.assignees.length > 0 ? subject.assignees : [undefined] : [subject.ownerId ?? undefined])
      .some((ownerId) => decideAccess(actorId, access, { resource, action, record: ownerId === undefined ? {} : { ownerId } }).allowed);
  };
  const audit = (request: FastifyRequest, subject: 'inbox_contacts' | 'parties'): NonNullable<RecordContext['audit']> => async (tx, event: ConsentEvent) => {
    await auditHook(request, sink)([{
      action: event.action === 'concedido' ? 'messaging.consent.granted' : 'messaging.consent.revoked', resource: subject, recordId: (event.contactId ?? event.partyId)!,
      summary: event.action === 'concedido' ? 'Consentimento de mensagens registrado' : 'Pedido para não receber mensagens registrado', after: { eventId: event.id, purpose: event.purpose, origin: event.origin },
    }], tx as DatabaseTransaction);
  };

  for (const [path, resource, table] of [['contacts', 'inbox', 'inbox_contacts'], ['parties', 'customers', 'parties']] as const) {
    const url = `/api/messaging/${path}/:id/consents`;
    const targetOf = (request: FastifyRequest): ConsentTarget => {
      const id = String((request.params as { id?: unknown }).id ?? '').toLowerCase();
      if (!UUID.test(id)) throw new MessagingError('MESSAGING_CONTACT_NOT_FOUND');
      return path === 'contacts' ? { contactId: id } : { partyId: id };
    };
    app.get(url, { schema: { ...schemas.view, ...semFiltros() }, preValidation: accessFirst(resource, 'view', 'workspace:data:read') }, async (request) => {
      const { scope } = sessionOf(request, 'workspace:data:read');
      return successResponse(await consents.view(scope, targetOf(request), { authorize: await authorizer(request, resource, 'view') }), request.id);
    });
    app.post(url, { schema: schemas.record, preValidation: accessFirst(resource, 'edit', 'workspace:data:write'), config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
      const { scope, actorId } = sessionOf(request, 'workspace:data:write');
      const target = targetOf(request);
      const { occurredAt, ...body } = recordBody.parse(request.body);
      const key = request.headers['idempotency-key'];
      const input = {
        ...body, purpose: body.purpose ?? 'todas', origin: body.origin ?? 'outro',
        ...(occurredAt ? { occurredAt: new Date(occurredAt) } : {}), ...(typeof key === 'string' ? { idempotencyKey: z.string().trim().min(8).max(200).parse(key) } : {}),
      } as RecordConsentInput;
      const result = await consents.record(scope, target, input, { actorId, authorize: await authorizer(request, resource, 'edit'), audit: audit(request, table) });
      return reply.code(result.replayed ? 200 : 201).send(successResponse(result, request.id));
    });
  }

  app.get('/api/messaging/templates', { schema: { ...schemas.templates, ...semFiltros() }, preValidation: accessFirst('inbox', 'view', 'workspace:data:read') }, async (request) => {
    const rows = await templates.list(sessionOf(request, 'workspace:data:read').scope);
    const last = rows.reduce<Date | null>((latest, row) => (latest && latest > row.syncedAt ? latest : row.syncedAt), null);
    return successResponse({ items: rows.map((row) => ({ ...row, usable: row.status === 'APPROVED' && row.supported })), lastSyncedAt: last }, request.id);
  });

  app.post('/api/messaging/templates/sync', { schema: schemas.sync, preValidation: accessFirst('settings', 'edit', 'workspace:data:write'), config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request) => {
    const { scope } = sessionOf(request, 'workspace:data:write');
    return successResponse(await templates.sync(scope, async (tx, result) => {
      await auditHook(request, sink)([{ action: 'messaging.templates.synced', resource: 'messaging_templates', summary: 'Modelos de mensagem atualizados a partir da Meta', after: result }], tx as DatabaseTransaction);
    }), request.id);
  });
}
