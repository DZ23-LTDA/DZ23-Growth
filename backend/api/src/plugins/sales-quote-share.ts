import { hkdfSync } from 'node:crypto';

import { z } from 'zod';

import { AccessDeniedError, accessDeniedMessage } from '../access-control/require-access.js';
import { AuditWriteError, auditSinkOf, recordAuditMaybeInForeignTransaction } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { versionSchema } from '../database/row-version.js';
import { DrizzlePartiesRepository } from '../parties/parties.repository.js';
import { salesAccessFirst } from '../routes/sales/sales.handlers.js';
import { DrizzleQuoteShareLinks, postgresQuoteSeller } from '../sales/quote-share.repository.js';
import {
  PUBLIC_QUOTE_PER_MINUTE,
  PublicQuoteRateLimiter,
  QuoteShareError,
  QuoteShareService,
} from '../sales/quote-share.service.js';
import { decideSalesRecord } from '../sales/sales-access.js';
import { postgresSalesStore, salesDocumentNotFound } from '../sales/sales.service.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AuditSink } from '../audit-trail/index.js';
import type { PartiesRepository } from '../parties/parties.types.js';
import type {
  QuoteAuditWriter,
  QuoteEmailSender,
  QuoteSellerLookup,
  QuoteShareContext,
  QuoteShareLinksRepository,
} from '../sales/quote-share.service.js';
import type { SalesStore } from '../sales/sales.service.js';
import type { SalesScope } from '../sales/sales.types.js';

export type SalesQuoteSharePluginDependencies = {
  /** O mesmo armazenamento das vendas (C4). Sem ele: Postgres (`app.database`). App de teste: `inMemorySalesStore()`. */
  store?: SalesStore<unknown>;
  /** Links e envios. Sem ele: Postgres. App de teste: `InMemoryQuoteShareLinks`. */
  links?: QuoteShareLinksRepository<unknown>;
  /** Nome do cliente na página. Sem ele: Postgres. */
  parties?: Pick<PartiesRepository<unknown>, 'get'>;
  /** Cabeçalho da empresa (configurações da empresa). Sem ele: Postgres. */
  seller?: QuoteSellerLookup;
  /** Porta de e-mail. Sem ela, enviar responde 503 QUOTE_EMAIL_NOT_CONFIGURED (nada sai). */
  email?: QuoteEmailSender;
  /** Sem ela: a trilha da app (`app.auditTrail`). Sem nenhuma, toda escrita responde 503 (falha fechada). */
  audit?: AuditSink;
  /** Origem do app para o link. Sem ela: APP_PUBLIC_URL. */
  publicBaseUrl?: string;
  /** Segredo do HMAC do IP de quem decide. Sem ele: AUDIT_IP_SALT (fora de produção, um valor fixo de desenvolvimento). */
  ipHashSecret?: string;
  /** Limite das rotas públicas por IP (padrão 30/min). */
  publicRateLimiter?: PublicQuoteRateLimiter;
  now?: () => Date;
  today?: () => string;
};

const DEVELOPMENT_IP_SECRET = 'dz23-f2-c9-ip-somente-desenvolvimento-e-teste';

/**
 * F2-C9: orçamento por link — aprovação online e envio por e-mail.
 *
 *   POST   /api/sales/documents/:id/share       → { url, expiresAt }   (revoga o link anterior)   sales: editar
 *   DELETE /api/sales/documents/:id/share       → { revoked }                                       sales: editar
 *   POST   /api/sales/documents/:id/send-email  { to, url, message?, idempotencyKey? }             sales: editar
 *   GET    /api/public/quotes/:token            (sem sessão, 30/min por IP)                         público
 *   POST   /api/public/quotes/:token/decision   { decision: aprovado|recusado, name, comment? }     público
 *
 * Acesso: fragmento `f2-orcamento-link` do inventário de rotas. Regras e segurança do token em
 * `sales/quote-share.service.ts`. Junção: `app.ts` chama `registerSalesQuoteShareRoutes(app, { ... })`
 * depois de `registerSalesRoutes` (usa `app.access`, `app.auditTrail` e `app.config`).
 */
export async function registerSalesQuoteShareRoutes(app: FastifyInstance, dependencies: SalesQuoteSharePluginDependencies = {}): Promise<void> {
  const config = app.hasDecorator('config') ? app.config : undefined;
  const publicBaseUrl = dependencies.publicBaseUrl ?? config?.get('APP_PUBLIC_URL');
  if (!publicBaseUrl) throw new Error('QUOTE_SHARE_PUBLIC_URL_REQUIRED');
  const secret = dependencies.ipHashSecret ?? config?.get('AUDIT_IP_SALT')
    ?? (config?.get('NODE_ENV') === 'production' ? undefined : DEVELOPMENT_IP_SECRET);
  if (!secret) throw new Error('QUOTE_SHARE_IP_SECRET_REQUIRED');
  const ipHashKey = Buffer.from(hkdfSync('sha256', secret, 'dz23-f2-c9', 'quote-decision-ip', 32));

  const service = new QuoteShareService<unknown>({
    store: dependencies.store ?? (postgresSalesStore(app.database) as SalesStore<unknown>),
    links: dependencies.links ?? (new DrizzleQuoteShareLinks(app.database) as QuoteShareLinksRepository<unknown>),
    parties: dependencies.parties ?? new DrizzlePartiesRepository(app.database),
    seller: dependencies.seller ?? postgresQuoteSeller(app.database),
    ...(dependencies.email ? { email: dependencies.email } : {}),
    publicBaseUrl,
    ipHashKey,
    ...(dependencies.now ? { now: dependencies.now } : {}),
    ...(dependencies.today ? { today: dependencies.today } : {}),
  });
  const audit = (): AuditSink | undefined => dependencies.audit ?? auditSinkOf(app);
  const limiter = dependencies.publicRateLimiter ?? new PublicQuoteRateLimiter();
  const publicLimit = async (request: FastifyRequest): Promise<void> => {
    const verdict = limiter.consume(request.ip || 'sem-ip');
    if (!verdict.allowed) throw new QuoteShareError('QUOTE_LINK_RATE_LIMITED', { retryAfterSeconds: verdict.retryAfterSeconds });
  };
  const publicConfig = { rateLimit: { max: PUBLIC_QUOTE_PER_MINUTE, timeWindow: '1 minute' } };
  const privateConfig = { rateLimit: { max: 30, timeWindow: '1 minute' } };

  app.post('/api/sales/documents/:id/share', { schema: shareRouteSchema, config: privateConfig, preValidation: salesAccessFirst('edit') }, async (request) => {
    const context = await quoteContext(request, audit());
    const id = idOf(request);
    shareBodySchema.parse(request.body ?? {});
    const shared = await service.share(context, id);
    return successResponse({ url: shared.url, expiresAt: shared.expiresAt }, request.id);
  });

  app.delete('/api/sales/documents/:id/share', { schema: revokeRouteSchema, config: privateConfig, preValidation: salesAccessFirst('edit') }, async (request) => {
    const context = await quoteContext(request, audit());
    const id = idOf(request);
    return successResponse(await service.revoke(context, id), request.id);
  });

  app.post('/api/sales/documents/:id/send-email', { schema: sendEmailRouteSchema, config: privateConfig, preValidation: salesAccessFirst('edit') }, async (request) => {
    const context = await quoteContext(request, audit());
    const id = idOf(request);
    const parsed = sendEmailBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) throw new QuoteShareError('QUOTE_EMAIL_INVALID');
    const body = parsed.data;
    const sent = await service.sendEmail(context, id, {
      to: body.to,
      url: body.url,
      ...(body.message !== undefined ? { message: body.message } : {}),
      ...(body.idempotencyKey !== undefined ? { idempotencyKey: body.idempotencyKey } : {}),
    });
    return successResponse(sent, request.id);
  });

  app.get('/api/public/quotes/:token', { schema: publicViewRouteSchema, config: publicConfig, onRequest: publicLimit }, async (request, reply) => {
    privateHeaders(reply);
    const view = await service.publicView(tokenOf(request));
    return successResponse(view, request.id);
  });

  app.post('/api/public/quotes/:token/decision', { schema: decisionRouteSchema, config: publicConfig, onRequest: publicLimit }, async (request, reply) => {
    privateHeaders(reply);
    const parsed = decisionBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) throw new QuoteShareError('QUOTE_DECISION_INVALID');
    const sink = audit();
    const writer: QuoteAuditWriter = async (event, transaction) => {
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await recordAuditMaybeInForeignTransaction(sink, request, event, transaction);
    };
    const result = await service.decide(tokenOf(request), {
      decision: parsed.data.decision,
      name: parsed.data.name,
      ...(parsed.data.comment !== undefined ? { comment: parsed.data.comment } : {}),
      ...(parsed.data.version !== undefined ? { version: parsed.data.version } : {}),
    }, { ip: request.ip, audit: writer });
    return successResponse(result, request.id);
  });
}

/* ------------------------------------------------------------------------------------------------
 * Contexto das rotas internas (mesmo critério das rotas de vendas da C4)
 * ---------------------------------------------------------------------------------------------- */

function queryObject(request: FastifyRequest): Record<string, unknown> {
  return typeof request.query === 'object' && request.query !== null ? request.query as Record<string, unknown> : {};
}

/** Empresa ATIVA da sessão (`?companyId` de outra: 403) + RBAC de escrita. */
function sessionScope(request: FastifyRequest): SalesScope {
  requireAuthentication(request);
  const requested = queryObject(request).companyId;
  const companyId = typeof requested === 'string' && requested.trim() !== '' ? requested.trim() : undefined;
  const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
  requirePermission(request, 'workspace:data:write', { ...scope, scope: 'company' });
  return scope;
}

async function quoteContext(request: FastifyRequest, sink: AuditSink | undefined): Promise<QuoteShareContext> {
  const scope = sessionScope(request);
  const actorId = requireAuthentication(request).id;
  const service = request.server.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  const access = await service.forRequest(request);
  return {
    scope,
    actorId,
    audit: async (event, transaction) => {
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await recordAuditMaybeInForeignTransaction(sink, request, event, transaction);
    },
    authorize: (ownerId, action) => {
      const decision = decideSalesRecord(actorId, access, ownerId, action);
      if (decision.allowed) return;
      // Quem não vê o orçamento não fica sabendo que ele existe.
      if (!decideSalesRecord(actorId, access, ownerId, 'view').allowed) throw salesDocumentNotFound();
      throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, { resource: 'sales', action }));
    },
  };
}

const idParamsSchema = z.object({ id: z.string().trim().min(1).max(100) });
const companyQuerySchema = z.object({ companyId: z.string().optional() }).strict();
const shareBodySchema = z.object({}).strict();
const sendEmailBodySchema = z.object({
  to: z.string().trim().min(3).max(254),
  url: z.string().trim().min(43).max(500),
  message: z.string().max(2000).optional(),
  idempotencyKey: z.string().trim().min(8).max(200).optional(),
}).strict();
const decisionBodySchema = z.object({
  decision: z.enum(['aprovado', 'recusado']),
  name: z.string().max(400),
  comment: z.string().max(2000).optional(),
  version: versionSchema('do orçamento').optional(),
}).strict();

function idOf(request: FastifyRequest): string {
  companyQuerySchema.parse(queryObject(request));
  return idParamsSchema.parse(request.params).id;
}

function tokenOf(request: FastifyRequest): string {
  const token = (request.params as { token?: unknown } | undefined)?.token;
  return typeof token === 'string' ? token : '';
}

/** A página pública não vai para buscador nem passa o link adiante no Referer. */
function privateHeaders(reply: FastifyReply): void {
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('X-Robots-Tag', 'noindex, nofollow');
}

/* ------------------------------------------------------------------------------------------------
 * OpenAPI (só documentação; a validação é o zod no tratador)
 * ---------------------------------------------------------------------------------------------- */

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${description} (HTTP ${status}).`,
    type: 'object',
    additionalProperties: true,
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object',
        required: ['code', 'message'],
        additionalProperties: true,
        properties: {
          code: { type: 'string', enum: [...codes] },
          message: { type: 'string' },
          details: { type: 'object', additionalProperties: true },
        },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', 'QUOTE_EMAIL_INVALID', 'QUOTE_DECISION_INVALID'], 'Pedido inválido');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite editar vendas (ou só as próprias)');
const E404 = errorEnvelope(404, ['SALES_DOCUMENT_NOT_FOUND'], 'Orçamento não encontrado (ou de outra empresa, ou de outro vendedor para "só os seus")');
const E404_PUBLIC = errorEnvelope(404, ['QUOTE_LINK_NOT_FOUND'], 'Link inválido, revogado, vencido ou de orçamento que não está mais disponível (mesma resposta para todos)');
const E409 = errorEnvelope(409, ['QUOTE_SHARE_NOT_ALLOWED', 'QUOTE_LINK_REQUIRED', 'SALES_INVALID_TRANSITION'], 'Orçamento fora da situação que aceita link, ou sem link ativo para o e-mail');
const E409_PUBLIC = errorEnvelope(409, ['QUOTE_ALREADY_DECIDED', 'QUOTE_DECISION_CLOSED', 'QUOTE_CHANGED'], 'O orçamento já recebeu outra resposta, não aguarda mais a resposta do cliente ou mudou depois que a página abriu');
const E422 = errorEnvelope(422, ['QUOTE_SHARE_EXPIRED'], 'A validade do orçamento já passou');
const E429 = errorEnvelope(429, ['QUOTE_EMAIL_RATE_LIMITED', 'QUOTE_LINK_RATE_LIMITED', 'RATE_LIMIT_EXCEEDED'], 'Limite atingido (com Retry-After)');
const E502 = errorEnvelope(502, ['QUOTE_EMAIL_FAILED'], 'O provedor de e-mail recusou; nada foi registrado');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED', 'QUOTE_EMAIL_NOT_CONFIGURED'], 'A auditoria não gravou (nada mudou) ou o e-mail não está configurado');

const security = [{ bearerAuth: [] }];
const tags = ['sales'];
const id = { type: 'object', properties: { id: { type: 'string', description: 'UUID do orçamento' } } } as const;
const token = { type: 'object', properties: { token: { type: 'string', description: 'Token do link (43 caracteres base64url)' } } } as const;

const shareRouteSchema = {
  tags, security,
  summary: 'Gera o link público de aprovação do orçamento',
  description: 'Revoga o link anterior. Expira na validade do orçamento (fim do dia, Brasília), no máximo 60 dias. Rascunho vira enviado. '
    + 'O token só aparece nesta resposta; o banco guarda o SHA-256.',
  params: id,
  response: { 200: ok('{ url, expiresAt }'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 },
} as const;

const revokeRouteSchema = {
  tags, security,
  summary: 'Revoga o link público do orçamento',
  params: id,
  response: { 200: ok('{ revoked }'), 401: E401, 403: E403, 404: E404, 503: E503 },
} as const;

const sendEmailRouteSchema = {
  tags, security,
  summary: 'Envia o link ativo do orçamento por e-mail',
  description: 'Corpo: { to, url (o link recebido ao gerar), message?, idempotencyKey? }. 20 por hora por empresa; repetir a chave não envia de novo.',
  params: id,
  body: { type: 'object', properties: { to: { type: 'string' }, url: { type: 'string' }, message: { type: 'string' }, idempotencyKey: { type: 'string' } } },
  response: { 200: ok('{ id, sentAt, recipient (mascarado), provider }'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 429: E429, 502: E502, 503: E503 },
} as const;

const publicViewRouteSchema = {
  tags: ['public'],
  summary: 'Orçamento pelo link (sem sessão)',
  description: 'Empresa, cliente, itens, totais, validade, parcelas, observação e rodapé; sem custo, observação interna, dono nem ids internos. 30 por minuto por IP.',
  params: token,
  response: { 200: ok('{ seller, customer, quote, decision }'), 404: E404_PUBLIC, 429: E429 },
} as const;

const decisionRouteSchema = {
  tags: ['public'],
  summary: 'Aprovação ou recusa do orçamento pelo cliente (sem sessão)',
  description: 'Corpo: { decision: aprovado | recusado, name, comment?, version? (quote.version da página: se o orçamento mudou, 409 QUOTE_CHANGED) }. Decisão final; a mesma repetida devolve o mesmo resultado; outra, 409.',
  params: token,
  body: { type: 'object', properties: { decision: { type: 'string', description: 'aprovado ou recusado' }, name: { type: 'string' }, comment: { type: 'string' }, version: { type: 'string' } } },
  response: { 200: ok('{ number, decision, decidedBy, decidedAt, status }'), 400: E400, 404: E404_PUBLIC, 409: E409_PUBLIC, 429: E429, 503: E503 },
} as const;
