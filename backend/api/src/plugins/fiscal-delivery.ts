import { z } from 'zod';

import { AccessContextError } from '../access-control/access.service.js';
import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess, requireCompanyWideAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { buildContentDisposition } from '../storage/index.js';
import { readDunningChannelsEnv } from '../dunning/channels/channel.port.js';
import { createDunningChannelResolver } from '../dunning/dunning.job.js';
import {
  FISCAL_DELIVERY_ERROR_CODES,
  FiscalBatchExportService,
  FiscalDeliveryService,
  FiscalSelectionDownloadService,
  FISCAL_EXPORT_STATUSES,
  MAX_SELECTION_DOCUMENTS,
  MAX_EXPORT_DOWNLOAD_TTL_SECONDS,
  fiscalDeliveryErrorStatus,
  postgresFiscalDeliveryBackend,
} from '../fiscal/delivery/index.js';
import { fiscalActorNames } from '../fiscal/actor-names.js';
import { EmailIntegrationConsumer } from '../integration-connections/email-integration.consumer.js';
import { userDisplayNameResolver } from '../routes/audit-trail/audit-trail.handlers.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { documentQuery, documentParams } from './openapi-request-body.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AccessAction, AccessResource } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { DunningChannelResolver } from '../dunning/channels/channel.port.js';
import type { FiscalActorNameResolver } from '../fiscal/actor-names.js';
import type { FiscalDeliveryBackend, FiscalDeliveryContext, FiscalDeliveryStorage } from '../fiscal/delivery/index.js';
import type { FiscalScope } from '../fiscal/issuance/index.js';

/**
 * F4-G2: envio da nota ao cliente e ao contador e exportação por competência.
 *
 *   GET  /api/fiscal/v2/delivery-settings/:establishmentId   fiscal_setup: ver       configuração do envio automático (padrão desligado)
 *   PUT  /api/fiscal/v2/delivery-settings/:establishmentId   fiscal_setup: aprovar   liga/desliga o envio automático e guarda o e-mail do contador
 *   POST /api/fiscal/v2/documents/:id/deliveries             fiscal: editar          envia a nota autorizada (cliente ou contador); idempotente
 *   GET  /api/fiscal/v2/documents/:id/deliveries             fiscal: ver             histórico de envios (e-mail mascarado)
 *   POST /api/fiscal/v2/exports                              fiscal: ver             pede a exportação de uma competência (o worker gera)
 *   GET  /api/fiscal/v2/exports                              fiscal: ver             exportações
 *   GET  /api/fiscal/v2/exports/:id                          fiscal: ver             situação da exportação
 *   GET  /api/fiscal/v2/exports/:id/download                 fiscal: ver             URL assinada curta (300 s; até 900 s)
 *   GET  /api/public/fiscal/files?t=<token>                     público (token assinado)  302 para uma URL de armazenamento de 60 s
 *   POST /api/fiscal/v2/documents/download-selection         fiscal: ver             F4-SRV-TELAS: link curto (300 s) do ZIP da seleção (até 50 notas)
 *   GET  /api/public/fiscal/selection?t=<token>                 público (token assinado)  o ZIP da seleção montado na hora (sha256 conferido)
 *
 * Ordem (padrão da G1): sessão (401) → empresa → RBAC `workspace:data:*` → perfil (403 ACCESS_*) no `preValidation` → zod (400) →
 * serviço ("só os seus" pelo dono da operação de origem; falha fechada) com a trilha na mesma transação.
 * Junção (`app.ts`), depois de `registerFiscalFileRoutes`: `await registerFiscalDeliveryRoutes(app);`
 */
export type FiscalDeliveryPluginDependencies = {
  backend?: FiscalDeliveryBackend<unknown>;
  storage?: FiscalDeliveryStorage;
  channels?: DunningChannelResolver;
  clock?: { now(): Date };
  audit?: AuditSink;
  /** Segredo (≥ 32 bytes) da assinatura dos links; padrão `JWT_SECRET`. */
  linkSecret?: string;
  /** Base pública da API; padrão `API_PUBLIC_URL`. */
  publicBaseUrl?: string;
  /** F4-SRV-TELAS (C2): nome de exibição de quem pediu cada envio. Padrão: `app.users` (só o nome, nunca o e-mail). */
  actorNames?: FiscalActorNameResolver;
};

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const idParams = z.object({ id: UUID }).strict();
const establishmentParams = z.object({ establishmentId: UUID }).strict();
const tokenQuery = z.object({ t: z.string().min(10).max(700) }).strict();
const emptyQuery = z.object({}).strict();
const settingsBody = z.object({
  autoSendCustomer: z.boolean(),
  autoSendAccountant: z.boolean(),
  accountantEmail: z.string().trim().max(320).nullable(),
}).strict();
const sendBody = z.object({
  recipient: z.enum(['cliente', 'contador']).default('cliente'),
  to: z.string().trim().max(320).optional(),
  idempotencyKey: z.string().max(128),
}).strict().refine((body) => !(body.recipient === 'contador' && body.to !== undefined), { message: 'O e-mail do contador vem da configuração do estabelecimento; não informe 	o.', path: ['to'] });
const exportBody = z.object({
  establishmentId: UUID,
  competence: z.string().max(7),
  environment: z.enum(['simulacao', 'homologacao', 'producao']).optional(),
}).strict();
const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).optional() }).strict();
const selectionBody = z.object({ documentIds: z.array(UUID).min(1).max(MAX_SELECTION_DOCUMENTS) }).strict();
const selectionQuery = z.object({ t: z.string().min(10).max(4_000) }).strict();
const downloadQuery = z.object({ ttlSeconds: z.coerce.number().int().min(1).max(MAX_EXPORT_DOWNLOAD_TTL_SECONDS).optional() }).strict();

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${status}: ${description}`,
    type: 'object',
    required: ['success', 'error'],
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object', required: ['code', 'message'], additionalProperties: true,
        properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const codesWith = (status: number) => FISCAL_DELIVERY_ERROR_CODES.filter((code) => fiscalDeliveryErrorStatus(code) === status);
const responses = (extra: Record<number, ReturnType<typeof errorEnvelope>> = {}) => ({
  200: { description: 'Dados', type: 'object', additionalProperties: true },
  201: { description: 'Criado', type: 'object', additionalProperties: true },
  400: errorEnvelope(400, ['VALIDATION_ERROR', ...codesWith(400)], 'Pedido inválido'),
  401: errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão'),
  403: errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite esta ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)'),
  404: errorEnvelope(404, codesWith(404), 'Não encontrado nesta empresa'),
  409: errorEnvelope(409, codesWith(409), 'A nota ou a exportação não está no estado certo'),
  410: errorEnvelope(410, codesWith(410), 'Prazo vencido'),
  422: errorEnvelope(422, ['VALIDATION_ERROR', ...codesWith(422)], 'Dado inválido'),
  503: errorEnvelope(503, ['AUDIT_WRITE_FAILED', ...codesWith(503)], 'Trilha ou armazenamento fora do ar'),
  ...extra,
});
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];

const schemas = {
  getSettings: { tags, security, summary: 'Configuração do envio automático da nota', description: 'Por estabelecimento; padrão DESLIGADO. Exige configurações fiscais: ver.', params: { type: 'object', properties: { establishmentId: { type: 'string', format: 'uuid' } } }, response: responses() },
  putSettings: {
    tags, security, summary: 'Liga ou desliga o envio automático ao cliente e ao contador',
    description: 'Corpo { autoSendCustomer, autoSendAccountant, accountantEmail|null }. Só nota autorizada DEPOIS de ligar e em produção é enviada sozinha. Exige configurações fiscais: aprovar.',
    params: { type: 'object', properties: { establishmentId: { type: 'string', format: 'uuid' } } }, response: responses(),
  },
  send: {
    tags, security, summary: 'Envia a nota autorizada ao cliente ou ao contador (links curtos, sem anexo)',
    description: 'Corpo { recipient? (cliente|contador), to? (só cliente), idempotencyKey (16–128) }. Mesma chave = mesmo envio (não manda dois e-mails; 200 com replay). '
      + 'Nota de simulação/homologação leva a faixa "sem valor fiscal" e nunca vai ao contador. O e-mail do destinatário não é guardado nem registrado em claro. Exige notas fiscais: editar.',
    params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } }, response: responses(),
  },
  list: { tags, security, summary: 'Histórico de envios da nota', description: 'E-mail mascarado, quando, quem (actorName: nome de exibição; null para o envio automático e para pessoa sem nome — nunca o e-mail), resultado. Exige notas fiscais: ver ("só os seus").', params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } }, response: responses() },
  requestExport: {
    tags, security, summary: 'Pede a exportação de uma competência (ZIP com XML e manifesto.csv)',
    description: `Corpo { establishmentId, competence (AAAA-MM), environment? (padrão produção) }. O worker gera; situação: ${FISCAL_EXPORT_STATUSES.join(', ')}. Perfil "só os seus" exporta só as próprias notas. Exige notas fiscais: ver.`,
    response: responses(),
  },
  listExports: { tags, security, summary: 'Exportações fiscais', description: 'Exige notas fiscais: ver.', response: responses() },
  getExport: { tags, security, summary: 'Situação da exportação', description: 'Exige notas fiscais: ver.', params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } }, response: responses() },
  downloadExport: {
    tags, security, summary: 'Link curto do pacote da exportação',
    description: `URL assinada (ttlSeconds 1–${MAX_EXPORT_DOWNLOAD_TTL_SECONDS}; padrão 300) enquanto a exportação estiver no prazo (7 dias). Exige notas fiscais: ver.`,
    params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } }, response: responses(),
  },
  selection: {
    tags, security, summary: 'Link curto do ZIP com o XML e o PDF das notas selecionadas',
    description: `Corpo { documentIds (1–${MAX_SELECTION_DOCUMENTS}) }. Mesma permissão do download individual (notas fiscais: ver; "só os seus" pelo dono da `
      + 'operação: nota de outro → 404). Limites: 50 notas, 200 arquivos, 25 MB (413). Devolve { url, expiresInSeconds (300), documents, files, missing }; '
      + 'o ZIP leva manifesto.csv com o sha256 de cada arquivo e, se houver nota de simulação/homologação, SEM-VALOR-FISCAL.txt.',
    response: responses({ 413: errorEnvelope(413, codesWith(413), 'Seleção acima do limite de um arquivo só') }),
  },
  publicSelection: {
    tags: ['webhooks'], summary: 'ZIP da seleção de notas (público, link assinado de 300 s)',
    description: 'Confere assinatura e prazo, relê as notas com o mesmo "só os seus" e monta o ZIP com os arquivos guardados (sha256 conferido). Qualquer falha '
      + 'do link é o mesmo 404. 10/min por IP.',
    querystring: { type: 'object', properties: { t: { type: 'string' } } },
    response: {
      200: { description: 'Arquivo ZIP', type: 'string' },
      404: errorEnvelope(404, ['FISCAL_SELECTION_LINK_INVALID'], 'Link inválido ou vencido'),
      500: errorEnvelope(500, ['FISCAL_SELECTION_INTEGRITY'], 'Arquivo guardado não confere com o sha256 registrado'),
      503: errorEnvelope(503, ['FISCAL_SELECTION_STORAGE_UNAVAILABLE'], 'Armazenamento fora do ar'),
    },
  },
  publicFile: {
    tags: ['webhooks'], summary: 'Link do e-mail da nota fiscal (público, token assinado)',
    description: 'Confere assinatura, prazo e o envio no banco; responde 302 para uma URL de armazenamento de 60 s. Qualquer falha é o mesmo 404. 30/min por IP.',
    querystring: { type: 'object', properties: { t: { type: 'string' } } },
    response: { 302: { description: 'Redireciona ao arquivo', type: 'null' }, 404: errorEnvelope(404, ['FISCAL_DELIVERY_LINK_INVALID'], 'Link inválido ou vencido'), 503: errorEnvelope(503, ['FISCAL_DELIVERY_STORAGE_UNAVAILABLE'], 'Armazenamento fora do ar') },
  },
} as const;

function sessionOf(request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write'): { scope: FiscalScope; actorId: string } {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

/** Barreiras antes de qualquer leitura: sessão → empresa → RBAC → perfil. */
const accessFirst = (resource: AccessResource, action: AccessAction, permission: 'workspace:data:read' | 'workspace:data:write') => async (request: FastifyRequest) => {
  sessionOf(request, permission);
  // FIX-O9: a configuração (fiscal_setup) é da empresa inteira — "só os seus" recusa.
    await (resource === 'fiscal_setup' ? requireCompanyWideAccess : requireAccess)(request, { resource, action });
};

/** "Só os seus" em `fiscal`: true quando toda concessão é só dos seus (o dono nunca). Erro → true (falha fechada). */
async function ownOnly(request: FastifyRequest, action: 'view' | 'edit'): Promise<boolean> {
  try {
    const access = await request.server.access.forRequest(request);
    if (access.isOwner === true) return false;
    if (!decideAccess(request.actor?.id ?? '', access, { resource: 'fiscal', action }).allowed) return true;
    const grants = access.grants.filter((grant) => grant.resource === 'fiscal' && grant.actions.includes(action));
    return grants.length === 0 || grants.every((grant) => grant.ownOnly === true);
  } catch (error) {
    // FIX-O9 (20): só "sem empresa na sessão" falha fechada; qualquer outro erro propaga (500 com log).
    if (!(error instanceof AccessContextError)) throw error;
    return true;
  }
}

function privateHeaders(reply: FastifyReply): void {
  reply.header('Cache-Control', 'no-store');
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('X-Robots-Tag', 'noindex, nofollow');
}

export async function registerFiscalDeliveryRoutes(app: FastifyInstance, dependencies: FiscalDeliveryPluginDependencies = {}): Promise<void> {
  const config = app.hasDecorator('config') ? app.config : undefined;
  const backend = dependencies.backend ?? (postgresFiscalDeliveryBackend(app.database) as FiscalDeliveryBackend<unknown>);
  const storage: FiscalDeliveryStorage = dependencies.storage ?? (app.hasDecorator('storage') ? (app.storage as unknown as FiscalDeliveryStorage) : {
    putObject: async () => { throw new Error('armazenamento não registrado'); },
    getObject: async () => { throw new Error('armazenamento não registrado'); },
    deleteObject: async () => { throw new Error('armazenamento não registrado'); },
    createSignedDownloadUrl: async () => { throw new Error('armazenamento não registrado'); },
  });
  const clock = dependencies.clock ?? { now: () => new Date() };
  const channels = dependencies.channels ?? (() => {
    const connections = app.hasDecorator('integrationConnections') ? app.integrationConnections : undefined;
    return createDunningChannelResolver({
      env: readDunningChannelsEnv((config?.env ?? { NODE_ENV: 'development' }) as unknown as Readonly<Record<string, string | undefined>>),
      ...(connections ? { connections, emailConsumer: new EmailIntegrationConsumer({ connections }) } : {}),
    });
  })();
  const linkSecret = dependencies.linkSecret ?? config?.get('JWT_SECRET');
  const publicBaseUrl = dependencies.publicBaseUrl ?? config?.get('API_PUBLIC_URL');
  if (!linkSecret || !publicBaseUrl) throw new Error('FISCAL_DELIVERY_PUBLIC_CONFIG_REQUIRED');
  const logger = { error: (payload: Record<string, unknown>, message: string) => app.log.error(payload, message), warn: (payload: Record<string, unknown>, message: string) => app.log.warn(payload, message) };
  const delivery = new FiscalDeliveryService({ backend, channels, storage, linkSecret, publicBaseUrl, clock, logger });
  const exporter = new FiscalBatchExportService({ backend, storage, clock, logger });
  const selection = new FiscalSelectionDownloadService({ backend, storage, clock, linkSecret, publicBaseUrl, logger });
  const sink = dependencies.audit ?? auditSinkOf(app);
  const actorNames: FiscalActorNameResolver = dependencies.actorNames
    ?? (async (ids) => userDisplayNameResolver(app.hasDecorator('users') ? app.users : undefined)(ids));

  const contextOf = async (request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write', action: 'view' | 'edit'): Promise<FiscalDeliveryContext> => {
    const session = sessionOf(request, permission);
    const hook = auditHook(request, sink);
    return {
      ...session.scope, actorId: session.actorId, actorKind: 'pessoa', requestId: request.id, ownOnly: await ownOnly(request, action),
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction as Parameters<typeof hook>[1]);
      },
    };
  };
  const write = { rateLimit: { max: 30, timeWindow: '1 minute' } };

  app.get('/api/fiscal/v2/delivery-settings/:establishmentId', { schema: { ...schemas.getSettings, ...documentQuery(emptyQuery), ...documentParams(establishmentParams) }, preValidation: accessFirst('fiscal_setup', 'view', 'workspace:data:read') }, async (request) => {
    const { establishmentId } = establishmentParams.parse(request.params ?? {});
    emptyQuery.parse(request.query ?? {});
    return successResponse({ settings: await delivery.getSettings(await contextOf(request, 'workspace:data:read', 'view'), establishmentId) }, request.id);
  });

  app.put('/api/fiscal/v2/delivery-settings/:establishmentId', { schema: schemas.putSettings, config: write, preValidation: accessFirst('fiscal_setup', 'approve', 'workspace:data:write') }, async (request) => {
    const { establishmentId } = establishmentParams.parse(request.params ?? {});
    const body = settingsBody.parse(request.body ?? {});
    return successResponse({ settings: await delivery.putSettings(await contextOf(request, 'workspace:data:write', 'edit'), establishmentId, body) }, request.id);
  });

  app.post('/api/fiscal/v2/documents/:id/deliveries', { schema: schemas.send, config: write, preValidation: accessFirst('fiscal', 'edit', 'workspace:data:write') }, async (request, reply) => {
    const { id } = idParams.parse(request.params ?? {});
    const body = sendBody.parse(request.body ?? {});
    const ctx = await contextOf(request, 'workspace:data:write', 'edit');
    const result = body.recipient === 'contador'
      ? (await delivery.sendToAccountant(ctx, id, { idempotencyKey: body.idempotencyKey }))
      : await delivery.sendToCustomer(ctx, id, { ...(body.to === undefined ? {} : { to: body.to }), idempotencyKey: body.idempotencyKey });
    reply.code(result.replay ? 200 : 201);
    return successResponse(result, request.id);
  });

  app.get('/api/fiscal/v2/documents/:id/deliveries', { schema: { ...schemas.list, ...documentQuery(emptyQuery), ...documentParams(idParams) }, preValidation: accessFirst('fiscal', 'view', 'workspace:data:read') }, async (request) => {
    const { id } = idParams.parse(request.params ?? {});
    emptyQuery.parse(request.query ?? {});
    const deliveries = await delivery.listDeliveries(await contextOf(request, 'workspace:data:read', 'view'), id);
    const nameOf = await fiscalActorNames(actorNames, deliveries.map((item) => ({ actorId: item.requestedBy, actorKind: item.trigger === 'automatico' ? 'sistema' : 'pessoa' })));
    return successResponse({
      deliveries: deliveries.map((item) => ({ ...item, actorName: nameOf({ actorId: item.requestedBy, actorKind: item.trigger === 'automatico' ? 'sistema' : 'pessoa' }) })),
    }, request.id);
  });

  app.post('/api/fiscal/v2/exports', { schema: schemas.requestExport, config: write, preValidation: accessFirst('fiscal', 'view', 'workspace:data:write') }, async (request, reply) => {
    const body = exportBody.parse(request.body ?? {});
    const result = await exporter.requestExport(await contextOf(request, 'workspace:data:write', 'view'), {
      establishmentId: body.establishmentId, competence: body.competence, ...(body.environment ? { environment: body.environment } : {}),
    });
    reply.code(result.replay ? 200 : 201);
    return successResponse(result, request.id);
  });

  app.get('/api/fiscal/v2/exports', { schema: { ...schemas.listExports, ...documentQuery(listQuery) }, preValidation: accessFirst('fiscal', 'view', 'workspace:data:read') }, async (request) => {
    const query = listQuery.parse(request.query ?? {});
    return successResponse(await exporter.listExports(await contextOf(request, 'workspace:data:read', 'view'), query.limit === undefined ? {} : { limit: query.limit }), request.id);
  });

  app.get('/api/fiscal/v2/exports/:id', { schema: { ...schemas.getExport, ...documentQuery(emptyQuery), ...documentParams(idParams) }, preValidation: accessFirst('fiscal', 'view', 'workspace:data:read') }, async (request) => {
    const { id } = idParams.parse(request.params ?? {});
    emptyQuery.parse(request.query ?? {});
    return successResponse(await exporter.getExport(await contextOf(request, 'workspace:data:read', 'view'), id), request.id);
  });

  app.get('/api/fiscal/v2/exports/:id/download', { schema: { ...schemas.downloadExport, ...documentQuery(downloadQuery), ...documentParams(idParams) }, preValidation: accessFirst('fiscal', 'view', 'workspace:data:read') }, async (request) => {
    const { id } = idParams.parse(request.params ?? {});
    const query = downloadQuery.parse(request.query ?? {});
    return successResponse(await exporter.downloadUrl(await contextOf(request, 'workspace:data:read', 'view'), id, query.ttlSeconds === undefined ? {} : { ttlSeconds: query.ttlSeconds }), request.id);
  });

  app.post('/api/fiscal/v2/documents/download-selection', { schema: schemas.selection, config: write, preValidation: accessFirst('fiscal', 'view', 'workspace:data:read') }, async (request) => {
    const body = selectionBody.parse(request.body ?? {});
    return successResponse(await selection.requestLink(await contextOf(request, 'workspace:data:read', 'view'), { documentIds: body.documentIds }), request.id);
  });

  app.get('/api/public/fiscal/selection', { schema: schemas.publicSelection, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
    privateHeaders(reply);
    const { t } = selectionQuery.parse(request.query ?? {});
    const opened = await selection.open(t);
    return reply.code(200).header('content-type', 'application/zip').header('content-disposition', buildContentDisposition(opened.filename, 'attachment')).send(opened.body);
  });

  app.get('/api/public/fiscal/files', { schema: schemas.publicFile, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    privateHeaders(reply);
    const { t } = tokenQuery.parse(request.query ?? {});
    const opened = await delivery.openLink(t);
    return reply.code(302).header('location', opened.url).send();
  });
}
