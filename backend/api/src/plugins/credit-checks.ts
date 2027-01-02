import { z } from 'zod';

import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess } from '../access-control/require-access.js';
import { auditSinkOf, AuditWriteError, recordAuditMaybeInForeignTransaction } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import {
  CreditCheckService,
  createCreditCheckProvider,
  creditPartyNotFound,
  drizzleCreditChecksStore,
} from '../credit/index.js';
import { decidePartyView, assertPartyDecision } from '../routes/parties/party-access.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { assertRecordDecision } from '../access-control/record-access.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AccessAction, EffectiveAccess } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/index.js';
import type { CreditCheckProvider, CreditChecksStore, CreditParty, CreditWriteContext } from '../credit/index.js';
import type { PartyScope } from '../parties/index.js';

/**
 * F2-B5: consulta de crédito da pessoa (cliente, fornecedor ou transportadora).
 *   POST /api/parties/:id/credit-checks  { confirmCost: true, force?: boolean, idempotencyKey }
 *        → 201 { check, reused: false } (consulta nova, paga) | 200 { check, reused: true } (de menos de 30 dias)
 *   GET  /api/parties/:id/credit-checks  → { items } (histórico, mais nova primeiro)
 * Acesso (fragmento `f2-credito` do inventário): `credit_checks.create` (POST) e `credit_checks.view`
 * (GET), decididos ANTES do corpo; depois, a pessoa precisa ser visível para quem pede (view em
 * customers/suppliers pelos papéis dela, com o dono para "só os seus") e o `credit_checks` também
 * vale com o dono da pessoa. Reconferido na transação, com a pessoa travada.
 * A situação resumida (`creditStatus`) continua na própria pessoa, para quem tem `customers.view`.
 * Junção: `app.ts` chama `registerCreditChecksRoutes(app)` depois do banco, do controle de acesso e
 * da trilha (usa `app.auditTrail`); o app de teste passa `{ store: inMemoryCreditChecksStore(<pessoas em memória>) }`.
 */
export type CreditChecksPluginDependencies = {
  /** Sem ele: Postgres (`app.database`, Drizzle, RLS por empresa). */
  store?: CreditChecksStore<unknown>;
  /** Sem ele: o do ambiente (CREDIT_PROVIDER). `null` = sem provedor (503 "aguardando credencial"). */
  provider?: CreditCheckProvider | null;
  /** Sem ele: CREDIT_CHECK_COST_HINT_CENTS do ambiente (ou null). */
  costHintCents?: number | null;
  /** Sem ela: a trilha da app. Sem nenhuma, toda consulta responde 503 (falha fechada). */
  audit?: AuditSink;
};

const companyQuerySchema = z.object({ companyId: z.string().trim().min(1).max(200).optional() }).strict();
const partyIdParamsSchema = z.object({ id: z.string().max(100) }).strict();
const createBodySchema = z.object({
  confirmCost: z.boolean().optional(),
  force: z.boolean().optional(),
  idempotencyKey: z.string().trim().min(8).max(200),
}).strict();

function queryObject(request: FastifyRequest): Record<string, unknown> {
  return typeof request.query === 'object' && request.query !== null ? request.query as Record<string, unknown> : {};
}

/** Empresa ATIVA da sessão (`?companyId` de outra: 403) + RBAC grosso. */
function sessionScope(request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write'): PartyScope {
  requireAuthentication(request);
  const requested = queryObject(request).companyId;
  const companyId = typeof requested === 'string' && requested.trim() !== '' ? requested.trim() : undefined;
  const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return scope;
}

/** `preValidation`: sessão, empresa, RBAC e `credit_checks.<ação>` antes de qualquer leitura do corpo. */
function creditAccessFirst(action: Extract<AccessAction, 'view' | 'create'>) {
  const permission = action === 'view' ? 'workspace:data:read' : 'workspace:data:write';
  return async (request: FastifyRequest): Promise<void> => {
    sessionScope(request, permission);
    await requireAccess(request, { resource: 'credit_checks', action });
  };
}

async function effectiveAccess(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

/** Vê a pessoa E tem `credit_checks.<ação>` valendo para o dono dela; quem não a vê recebe o 404 da pessoa inexistente. */
function enforceCreditAccess(actorId: string, access: EffectiveAccess, party: CreditParty, action: 'view' | 'create'): void {
  const subject = { roles: party.roles, ownerId: party.ownerId };
  assertPartyDecision(actorId, access, subject, decidePartyView(actorId, access, subject), creditPartyNotFound);
  const target = { resource: 'credit_checks' as const, action, record: { ownerId: party.ownerId } };
  // A pessoa já é vista: daqui em diante a recusa diz o motivo.
  assertRecordDecision({ decision: decideAccess(actorId, access, target), target: { resource: 'credit_checks', action }, visible: () => true, notFound: creditPartyNotFound });
}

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
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', 'CREDIT_COST_CONFIRMATION_REQUIRED'], 'Pedido inválido, ou consulta sem confirmCost: true (details.costHintCents traz o custo estimado em centavos, ou null)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil não tem credit_checks (create para consultar, view para o histórico) ou não vê a pessoa');
const E404 = errorEnvelope(404, ['PARTY_NOT_FOUND'], 'Cadastro não encontrado (ou de outra empresa)');
const E409 = errorEnvelope(409, ['CREDIT_IDEMPOTENCY_KEY_REUSED'], 'A chave de envio já foi usada em outra consulta');
const E422 = errorEnvelope(422, ['CREDIT_PARTY_DOCUMENT_REQUIRED', 'CREDIT_PARTY_ANONYMIZED', 'CREDIT_DOCUMENT_NOT_FOUND', 'CREDIT_PROVIDER_REJECTED'], 'Pessoa sem CPF/CNPJ, documento sem registro no provedor ou pedido recusado pelo provedor');
const E502 = errorEnvelope(502, ['CREDIT_PROVIDER_AUTH', 'CREDIT_PROVIDER_INVALID_RESPONSE'], 'O provedor recusou a credencial ou respondeu fora do contrato; nada foi gravado');
const E503 = errorEnvelope(503, ['CREDIT_PROVIDER_NOT_CONFIGURED', 'CREDIT_PROVIDER_UNAVAILABLE', 'CREDIT_PROVIDER_RATE_LIMITED', 'AUDIT_WRITE_FAILED', 'CREDIT_CHECK_NOT_RECORDED'], 'Consulta pronta aguardando a credencial do provedor, provedor fora do ar ou auditoria que não gravou; nada foi gravado. CREDIT_CHECK_NOT_RECORDED: consultada e cobrada, sem gravar; não repetir');
const E504 = errorEnvelope(504, ['CREDIT_PROVIDER_TIMEOUT'], 'O provedor não respondeu em 10 segundos; nada foi gravado');

// Sem `format: uuid`: id fora do formato responde 404 (como o inexistente), não 400 antes do perfil.
const params = { type: 'object', properties: { id: { type: 'string', description: 'UUID da pessoa' } } } as const;
const security = [{ bearerAuth: [] }];
const tags = ['parties'];

export const createCreditCheckRouteSchema = {
  tags, security,
  summary: 'Consulta o crédito da pessoa no provedor (Serasa) — pago, exige confirmCost',
  description: 'Corpo: { confirmCost: true, force?: boolean, idempotencyKey (8 a 200) }. Sem confirmCost: 400 com o custo estimado. '
    + 'Consulta de menos de 30 dias é devolvida sem nova cobrança (200, reused: true), salvo force. A mesma idempotencyKey devolve a mesma consulta. '
    + 'Sem provedor configurado: 503 CREDIT_PROVIDER_NOT_CONFIGURED. Exige credit_checks.create e ver a pessoa. Atualiza o creditStatus da pessoa.',
  params,
  body: {
    type: 'object',
    properties: {
      confirmCost: { type: 'boolean', description: 'Precisa ser true: a consulta é paga ao provedor.' },
      force: { type: 'boolean', description: 'Consulta de novo mesmo com uma de menos de 30 dias (nova cobrança).' },
      idempotencyKey: { type: 'string', description: '8 a 200 caracteres; repetir a chave devolve a mesma consulta.' },
    },
  },
  response: { 200: ok('{ check, reused: true } — consulta de menos de 30 dias, nada cobrado'), 201: ok('{ check, reused: false } — consulta nova'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 502: E502, 503: E503, 504: E504 },
} as const;

export const listCreditChecksRouteSchema = {
  tags, security,
  summary: 'Histórico das consultas de crédito da pessoa (mais nova primeiro)',
  description: 'Exige credit_checks.view e ver a pessoa. Só o resumo do relatório (score, faixa de risco, negativações, protestos, ações, falência, recomendação e base legal).',
  params,
  response: { 200: ok('{ items }'), 400: E400, 401: E401, 403: E403, 404: E404 },
} as const;

export async function registerCreditChecksRoutes(app: FastifyInstance, dependencies: CreditChecksPluginDependencies = {}): Promise<void> {
  const env = app.hasDecorator('config') ? app.config.env : undefined;
  const service = new CreditCheckService({
    store: dependencies.store ?? drizzleCreditChecksStore(app.database),
    provider: dependencies.provider !== undefined ? dependencies.provider : env ? createCreditCheckProvider(env) : null,
    costHintCents: dependencies.costHintCents !== undefined ? dependencies.costHintCents : env?.CREDIT_CHECK_COST_HINT_CENTS ?? null,
  });
  const sink = (): AuditSink | undefined => dependencies.audit ?? auditSinkOf(app);

  app.post('/api/parties/:id/credit-checks', { schema: createCreditCheckRouteSchema, preValidation: creditAccessFirst('create') },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const scope = sessionScope(request, 'workspace:data:write');
      const actorId = requireAuthentication(request).id;
      companyQuerySchema.parse(queryObject(request));
      const { id } = partyIdParamsSchema.parse(request.params);
      const command = createBodySchema.parse(request.body);
      const access = await effectiveAccess(request);
      const party = await service.getParty(scope, id);
      if (!party) throw creditPartyNotFound();
      enforceCreditAccess(actorId, access, party, 'create');
      const context: CreditWriteContext = {
        scope,
        actorId,
        authorize: (current) => enforceCreditAccess(actorId, access, current, 'create'),
        audit: async (event, transaction) => {
          const target = sink();
          if (!target) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
          await recordAuditMaybeInForeignTransaction(target, request, event, transaction);
        },
      };
      const result = await service.request(context, id, {
        idempotencyKey: command.idempotencyKey,
        ...(command.confirmCost !== undefined ? { confirmCost: command.confirmCost } : {}),
        ...(command.force !== undefined ? { force: command.force } : {}),
      });
      return reply.status(result.reused ? 200 : 201).send(successResponse(result, request.id));
    });

  app.get('/api/parties/:id/credit-checks', { schema: listCreditChecksRouteSchema, preValidation: creditAccessFirst('view') },
    async (request: FastifyRequest) => {
      const scope = sessionScope(request, 'workspace:data:read');
      const actorId = requireAuthentication(request).id;
      companyQuerySchema.parse(queryObject(request));
      const { id } = partyIdParamsSchema.parse(request.params);
      const access = await effectiveAccess(request);
      const party = await service.getParty(scope, id);
      if (!party) throw creditPartyNotFound();
      enforceCreditAccess(actorId, access, party, 'view');
      // F2-FIX1 (achado 5, LGPD): pessoa anonimizada não tem histórico servido. A limpeza física das
      // linhas de credit_checks é da H3 (anonimização); até lá, a leitura esconde.
      if (party.anonymized) return successResponse({ items: [] }, request.id);
      return successResponse({ items: await service.history(scope, id) }, request.id);
    });
}
