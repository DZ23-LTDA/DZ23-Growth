import { z } from 'zod';

import { decideAccess } from '../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage, requireAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf, recordAuditMaybeInForeignTransaction } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { versionSchema } from '../database/row-version.js';
import { DUNNING_CHANNELS, readDunningChannelsEnv } from '../dunning/channels/channel.port.js';
import { createDunningChannelResolver } from '../dunning/dunning.job.js';
import { DrizzleDunningRepository, DUNNING_MESSAGE_STATUSES } from '../dunning/dunning.repository.js';
import { DunningError, DunningService } from '../dunning/dunning.service.js';
import { DUNNING_TEMPLATE_KEYS } from '../dunning/templates.js';
import { EmailIntegrationConsumer } from '../integration-connections/email-integration.consumer.js';
import { PublicQuoteRateLimiter } from '../sales/quote-share.service.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { chargeVisibility } from './payments-charges.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AccessAction, AccessResource, EffectiveAccess } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { DunningChannelResolver } from '../dunning/channels/channel.port.js';
import type { DunningBackend, DunningContext, DunningPolicyInput } from '../dunning/dunning.service.js';
import type { FinanceScope } from '../finance/setup/setup.repository.js';

/**
 * F3-E7: régua de cobrança.
 *
 *   GET  /api/finance/dunning-policy                          configurações do financeiro: ver
 *   PUT  /api/finance/dunning-policy                          configurações do financeiro: editar
 *   GET  /api/finance/installments/:id/dunning                cobranças: ver (mensagens da parcela)
 *   POST /api/finance/installments/:id/dunning/pause|resume   cobranças: editar
 *   PUT  /api/parties/:id/dunning-prefs                       clientes: editar
 *   GET  /api/finance/dunning/messages?status&from&to         cobranças: ver (só parcelas visíveis ao perfil)
 *   POST /api/public/dunning/opt-out/:token                   sem sessão: "não quero mais receber" (10/min por IP)
 *
 * Ordem (padrão de rota F3): sessão (401) → empresa ativa → RBAC `workspace:data:*` → perfil (403 ACCESS_*) — no
 * `preValidation`, antes de ler o corpo — → zod (400) → serviço numa transação → trilha `dunning.*` na mesma
 * transação. Sobre a PARCELA: escopo de centro de custo (todo o rateio) e de conta do perfil (fora → 404, como
 * inexistente) e "só os seus" pelo dono (403 ACCESS_OWN_ONLY). Sobre o CLIENTE: "só os seus" pelo dono do cadastro.
 *
 * Junção (`app.ts`), depois do controle de acesso, da trilha e das conexões de integração:
 *   await registerDunningRoutes(app);
 */
export type DunningPluginDependencies = {
  /** Repositório + transação. Padrão: Postgres (`app.database`). Teste: `InMemoryDunningRepository`. */
  backend?: DunningBackend<unknown>;
  /** Canais. Padrão: ambiente (SMS_PROVIDER, WHATSAPP_DUNNING_PROVIDER, DUNNING_EMAIL_PROVIDER) + conexões da empresa. */
  channels?: DunningChannelResolver;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  tokenSecret?: string;
  publicBaseUrl?: string;
  publicRateLimiter?: PublicQuoteRateLimiter;
  now?: () => Date;
};

type Permission = 'workspace:data:read' | 'workspace:data:write';
type Session = { scope: FinanceScope; actorId: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const idParams = z.object({ id: z.string().max(100) }).strict();
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/u);
const channel = z.enum(DUNNING_CHANNELS);
const stepBody = z.object({
  offsetDays: z.number().int().min(-30).max(120),
  channels: z.array(channel).min(1).max(3),
  templateKey: z.enum(DUNNING_TEMPLATE_KEYS),
  attachCharge: z.boolean().default(true),
}).strict();
const policyBody = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  active: z.boolean().optional(),
  quietStart: time.optional(),
  quietEnd: time.optional(),
  allowSunday: z.boolean().optional(),
  whatsappTemplateName: z.string().trim().regex(/^[a-z0-9_]{1,512}$/u).nullable().optional(),
  whatsappTemplateLanguage: z.string().trim().regex(/^[a-z]{2,3}(?:_[A-Z]{2})?$/u).optional(),
  steps: z.array(stepBody).min(1).max(10).optional(),
  version: versionSchema('da régua').optional(),
}).strict().refine(({ version: _version, ...value }) => Object.keys(value).length > 0, { message: 'Nada para alterar.' });
const prefsBody = z.object({
  optedOut: z.boolean(),
  channels: z.array(channel).max(3).nullable().default(null),
  reason: z.string().trim().max(500).nullable().default(null),
}).strict();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);
const listQuery = z.object({
  status: z.enum(DUNNING_MESSAGE_STATUSES).optional(),
  from: date.optional(),
  to: date.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
}).strict();

/* ------------------------------------------------------------------------------------------------
 * OpenAPI (só documentação; quem valida é o zod, depois do acesso)
 * ---------------------------------------------------------------------------------------------- */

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

const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (campo fora do formato ou desconhecido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil não permite a ação, ou o registro é de outro dono ("só os seus")');
const E404 = errorEnvelope(404, ['DUNNING_INSTALLMENT_NOT_FOUND', 'DUNNING_PARTY_NOT_FOUND'], 'Parcela a receber ou cliente inexistente, de outra empresa ou fora do escopo de centro de custo/conta do perfil');
const E409 = errorEnvelope(409, ['DUNNING_INSTALLMENT_NOT_OPEN'], 'Parcela paga, cancelada ou renegociada');
const E409_POLICY = errorEnvelope(409, ['DUNNING_POLICY_CHANGED'], 'A régua mudou desde a versão lida (nada gravado)');
const E422 = errorEnvelope(422, ['DUNNING_POLICY_INVALID'], 'Régua inválida');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha não gravou (nada gravado)');
const security = [{ bearerAuth: [] }];
const tags = ['finance'];
const params = { type: 'object', properties: { id: { type: 'string', description: 'UUID' } } } as const;

const schemas = {
  getPolicy: { tags, security, summary: 'Régua de cobrança da empresa (passos, canais, janela de envio, modelo do WhatsApp)',
    description: 'Exige configurações do financeiro: ver.', response: { 200: ok('{ policy }'), 401: E401, 403: E403 } },
  putPolicy: { tags, security, summary: 'Altera a régua de cobrança',
    description: 'Corpo parcial { name?, active?, quietStart?, quietEnd? (dentro de 08:00–20:00), allowSunday?, whatsappTemplateName? (modelo aprovado na Meta, com {{1}} nome, {{2}} empresa, {{3}} valor, {{4}} vencimento, {{5}} link e o texto fixo "Para não receber mais estes lembretes, responda SAIR." — a resposta SAIR descadastra; null desliga o WhatsApp), '
      + 'whatsappTemplateLanguage?, steps? [{ offsetDays (−30 a 120, sem repetir), channels (email|sms|whatsapp), templateKey, attachCharge }] }. Passo tirado não some: as mensagens dele '
      + 'que ainda não saíram são canceladas. version? (campo version da régua lida; se ela mudou desde então: 409 DUNNING_POLICY_CHANGED, com details.changedBy e details.current, e nada é gravado). '
      + 'Exige configurações do financeiro: editar.', response: { 200: ok('{ policy }'), 400: E400, 401: E401, 403: E403, 409: E409_POLICY, 422: E422, 503: E503 } },
  installment: { tags, security, params, summary: 'Mensagens da régua de uma parcela a receber (sem o texto: só canal, situação, motivo e tentativas)',
    description: 'Exige cobranças: ver.', response: { 200: ok('{ installmentId, paused, status, messages }'), 400: E400, 401: E401, 403: E403, 404: E404 } },
  pause: { tags, security, params, summary: 'Pausa a régua desta parcela (nada é enviado enquanto pausada)',
    description: 'Exige cobranças: editar.', response: { 200: ok('{ installmentId, paused, status, messages }'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 503: E503 } },
  resume: { tags, security, params, summary: 'Retoma a régua desta parcela (os próximos passos voltam a valer)',
    description: 'Exige cobranças: editar.', response: { 200: ok('{ installmentId, paused, status, messages }'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 503: E503 } },
  prefs: { tags: ['parties'], security, params, summary: 'Preferência do cliente na régua (não receber, ou só alguns canais)',
    description: 'Corpo { optedOut, channels? (null = todos), reason? }. Mensagens que ainda não saíram e não valem mais são puladas. Exige clientes: editar.',
    response: { 200: ok('{ prefs }'), 400: E400, 401: E401, 403: E403, 404: E404, 503: E503 } },
  messages: { tags, security, summary: 'Mensagens da régua (filtros: situação, de, até); só parcelas visíveis ao perfil',
    description: 'Exige cobranças: ver.', response: { 200: ok('{ items }'), 400: E400, 401: E401, 403: E403 } },
  optOut: {
    tags: ['public'], summary: '"Não quero mais receber" pelo link da mensagem (sem login)',
    description: 'O token do link (43 caracteres, só o SHA-256 no banco) é o acesso. Marca o cliente para não receber a régua; repetir é inofensivo. 10 pedidos por minuto por IP.',
    params: { type: 'object', properties: { token: { type: 'string' } } },
    response: { 200: ok('{ companyName }'), 404: { description: '404: link inválido', type: 'object', additionalProperties: true }, 429: { description: '429: muitas tentativas', type: 'object', additionalProperties: true } },
  },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Acesso
 * ---------------------------------------------------------------------------------------------- */

function sessionOf(request: FastifyRequest, permission: Permission): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope: { tenantId: scope.tenantId, companyId: scope.companyId }, actorId: actor.id };
}

/** Sessão, empresa, RBAC e o recurso antes de qualquer leitura do corpo. */
function accessFirst(resource: AccessResource, action: AccessAction, permission: Permission) {
  return async (request: FastifyRequest): Promise<void> => {
    sessionOf(request, permission);
    await requireAccess(request, { resource, action });
  };
}

async function effectiveAccess(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server?.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

function scopeList(value: unknown): 'all' | string[] {
  if (value === 'all') return 'all';
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
}

function installmentAuthorizer(actorId: string, access: EffectiveAccess): DunningContext['authorizeInstallment'] {
  return (installment, action) => {
    if (access.isOwner !== true) {
      const centers = scopeList(access.scopes?.costCenterIds);
      const accounts = scopeList(access.scopes?.bankAccountIds);
      const centersOk = centers === 'all' || (installment.costCenterIds.length > 0 && installment.costCenterIds.every((id) => id !== null && centers.includes(id)));
      const accountOk = accounts === 'all' || installment.expectedBankAccountId === null || accounts.includes(installment.expectedBankAccountId);
      if (!centersOk || !accountOk) throw new DunningError('DUNNING_INSTALLMENT_NOT_FOUND');
    }
    const decision = decideAccess(actorId, access, { resource: 'charges', action, record: { ownerId: installment.ownerId } });
    if (!decision.allowed) throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, { resource: 'charges', action }));
  };
}

function partyAuthorizer(actorId: string, access: EffectiveAccess): DunningContext['authorizeParty'] {
  return (party) => {
    if (!party.roles.includes('customer')) throw new DunningError('DUNNING_PARTY_NOT_FOUND');
    const decision = decideAccess(actorId, access, { resource: 'customers', action: 'edit', record: { ownerId: party.ownerId } });
    if (!decision.allowed) throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, { resource: 'customers', action: 'edit' }));
  };
}

/* ------------------------------------------------------------------------------------------------
 * Serviço (um por app)
 * ---------------------------------------------------------------------------------------------- */

const servicesByApp = new WeakMap<FastifyInstance, DunningService<unknown>>();

export function dunningServiceFor(app: FastifyInstance, dependencies: DunningPluginDependencies = {}): DunningService<unknown> {
  const cached = servicesByApp.get(app);
  if (cached) return cached;
  const config = app.hasDecorator('config') ? app.config : undefined;
  const backend = dependencies.backend ?? (() => {
    const repository = new DrizzleDunningRepository(app.database);
    return { repository, transaction: (scope, work) => app.database.withTenantScope(scope, work) } as DunningBackend<unknown>;
  })();
  const channels = dependencies.channels ?? (() => {
    const connections = app.hasDecorator('integrationConnections') ? app.integrationConnections : undefined;
    return createDunningChannelResolver({
      env: readDunningChannelsEnv((config?.env ?? { NODE_ENV: 'development' }) as unknown as Readonly<Record<string, string | undefined>>),
      ...(connections ? { connections, emailConsumer: new EmailIntegrationConsumer({ connections }) } : {}),
    });
  })();
  const tokenSecret = dependencies.tokenSecret ?? config?.get('JWT_SECRET');
  const publicBaseUrl = dependencies.publicBaseUrl ?? config?.get('APP_PUBLIC_URL');
  if (!tokenSecret || !publicBaseUrl) throw new Error('DUNNING_PUBLIC_CONFIG_REQUIRED');
  const sink = dependencies.audit ?? auditSinkOf(app);
  const systemRequest = { id: 'publico:regua-cobranca', ip: undefined, authenticated: false } as unknown as FastifyRequest;
  const service = new DunningService<unknown>({
    backend, channels, tokenSecret, publicBaseUrl,
    systemAudit: async (scope, event, transaction) => {
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await recordAuditMaybeInForeignTransaction(sink, systemRequest, { ...event, scope }, transaction as DatabaseTransaction | undefined);
    },
    ...(dependencies.now ? { now: dependencies.now } : {}),
  });
  servicesByApp.set(app, service);
  return service;
}

function privateHeaders(reply: FastifyReply): void {
  reply.header('Cache-Control', 'no-store');
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('X-Robots-Tag', 'noindex, nofollow');
}

class DunningOptOutRateLimited extends Error {
  readonly statusCode = 429;
  readonly code = 'DUNNING_OPT_OUT_RATE_LIMITED';
  readonly expose = true;
  readonly responseHeaders: Record<string, string>;

  constructor(retryAfterSeconds: number) {
    super('Muitas tentativas. Aguarde um minuto e abra o link de novo.');
    this.responseHeaders = { 'Retry-After': String(retryAfterSeconds) };
  }
}

export const DUNNING_OPT_OUT_PER_MINUTE = 10;

export async function registerDunningRoutes(app: FastifyInstance, dependencies: DunningPluginDependencies = {}): Promise<void> {
  const service = dunningServiceFor(app, dependencies);
  const sink = dependencies.audit ?? auditSinkOf(app);
  const limiter = dependencies.publicRateLimiter ?? new PublicQuoteRateLimiter({ limit: DUNNING_OPT_OUT_PER_MINUTE });

  const contextOf = async (request: FastifyRequest, session: Session): Promise<DunningContext> => {
    const hook = auditHook(request, sink);
    const access = await effectiveAccess(request);
    return {
      actorId: session.actorId,
      authorizeInstallment: installmentAuthorizer(session.actorId, access),
      authorizeParty: partyAuthorizer(session.actorId, access),
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction as Parameters<typeof hook>[1]);
      },
    };
  };
  const idOf = (request: FastifyRequest, notFound: 'DUNNING_INSTALLMENT_NOT_FOUND' | 'DUNNING_PARTY_NOT_FOUND') => {
    const id = idParams.parse(request.params ?? {}).id;
    if (!UUID.test(id)) throw new DunningError(notFound);
    return id.toLowerCase();
  };
  const config = { rateLimit: { max: 30, timeWindow: '1 minute' } };

  app.get('/api/finance/dunning-policy', { schema: schemas.getPolicy, preValidation: accessFirst('finance_setup', 'view', 'workspace:data:read') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    return successResponse({ policy: await service.getPolicy(await contextOf(request, session), session.scope) }, request.id);
  });

  app.put('/api/finance/dunning-policy', { schema: schemas.putPolicy, config, preValidation: accessFirst('finance_setup', 'edit', 'workspace:data:write') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const body = policyBody.parse(request.body);
    const input = Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined)) as DunningPolicyInput & { version?: string };
    return successResponse({ policy: await service.updatePolicy(await contextOf(request, session), session.scope, input) }, request.id);
  });

  app.get('/api/finance/installments/:id/dunning', { schema: schemas.installment, preValidation: accessFirst('charges', 'view', 'workspace:data:read') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const installmentId = idOf(request, 'DUNNING_INSTALLMENT_NOT_FOUND');
    return successResponse(await service.installmentDunning(await contextOf(request, session), session.scope, installmentId), request.id);
  });

  for (const [suffix, paused] of [['pause', true], ['resume', false]] as const) {
    app.post(`/api/finance/installments/:id/dunning/${suffix}`, { schema: paused ? schemas.pause : schemas.resume, config,
      preValidation: accessFirst('charges', 'edit', 'workspace:data:write') }, async (request) => {
      const session = sessionOf(request, 'workspace:data:write');
      const installmentId = idOf(request, 'DUNNING_INSTALLMENT_NOT_FOUND');
      return successResponse(await service.setPaused(await contextOf(request, session), session.scope, installmentId, paused), request.id);
    });
  }

  app.put('/api/parties/:id/dunning-prefs', { schema: schemas.prefs, config, preValidation: accessFirst('customers', 'edit', 'workspace:data:write') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const body = prefsBody.parse(request.body);
    const partyId = idOf(request, 'DUNNING_PARTY_NOT_FOUND');
    return successResponse({ prefs: await service.updatePartyPrefs(await contextOf(request, session), session.scope, partyId, body) }, request.id);
  });

  app.get('/api/finance/dunning/messages', { schema: schemas.messages, preValidation: accessFirst('charges', 'view', 'workspace:data:read') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = listQuery.parse(request.query ?? {});
    const access = await effectiveAccess(request);
    const items = await service.listMessages(await contextOf(request, session), session.scope,
      { limit: query.limit, ...(query.status ? { status: query.status } : {}), ...(query.from ? { from: query.from } : {}), ...(query.to ? { to: query.to } : {}) },
      chargeVisibility(session.actorId, access));
    return successResponse({ items }, request.id);
  });

  app.post('/api/public/dunning/opt-out/:token', {
    schema: schemas.optOut,
    config: { rateLimit: { max: DUNNING_OPT_OUT_PER_MINUTE, timeWindow: '1 minute' } },
    onRequest: async (request) => {
      const verdict = limiter.consume(request.ip || 'sem-ip');
      if (!verdict.allowed) throw new DunningOptOutRateLimited(verdict.retryAfterSeconds);
    },
  }, async (request, reply) => {
    privateHeaders(reply);
    const token = (request.params as { token?: unknown } | undefined)?.token;
    return successResponse(await service.optOut(typeof token === 'string' ? token : ''), request.id);
  });
}
