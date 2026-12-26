import { z } from 'zod';

import { requireAccess, requireAnyAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { versionSchema } from '../database/row-version.js';
import {
  MAX_GENERATE_DAYS_BEFORE,
  MAX_RECURRENCE_ALLOCATIONS,
  MAX_RECURRENCE_COUNT,
  RECURRENCE_FREQUENCIES,
  RECURRENCE_STATUSES,
  RecurrencesService,
  postgresRecurrencesBackend,
} from '../finance/recurrences/recurrences.service.js';
import { FINANCE_DIRECTIONS, FINANCE_PAYMENT_METHODS } from '../../../shared/src/finance.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { documentQuery, documentParams } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction, EffectiveAccess } from '../access-control/access.types.js';
import type { AccessTarget } from '../access-control/access-policy.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { RecurrenceContext, RecurrenceEnd, RecurrenceTemplateInput, RecurrencesBackend } from '../finance/recurrences/recurrences.service.js';
import type { FinanceScope } from '../finance/setup/setup.repository.js';

/**
 * F3-B8: API dos lançamentos recorrentes (despesa e receita fixa).
 *
 *   GET   /api/finance/recurrences?direction&status   ver (receber OU pagar; com direction, ver aquela direção)
 *   POST  /api/finance/recurrences                    criar (idempotente pela idempotencyKey)
 *   GET   /api/finance/recurrences/:id                ver (com as ocorrências geradas)
 *   PATCH /api/finance/recurrences/:id                editar (vale para as próximas ocorrências)
 *   POST  /api/finance/recurrences/:id/pause          editar
 *   POST  /api/finance/recurrences/:id/resume         editar (pula o que venceu parado)
 *   POST  /api/finance/recurrences/:id/end            editar (final)
 *
 * Ordem (padrão F3): sessão (401) → empresa ativa → RBAC `workspace:data:*` → perfil (a ação em contas a
 * receber OU a pagar; 403 ACCESS_*) — no preValidation, antes do corpo — → zod (400) → serviço numa
 * transação da empresa com a trilha presa à requisição, na mesma transação. Com a regra carregada (ou o
 * corpo lido, no POST): a ação no recurso da DIREÇÃO (403), a visibilidade ("só os seus", centro de custo
 * de todo o rateio, conta esperada; fora → 404) e o escopo do que vai gravar (403 FINANCE_SCOPE_DENIED).
 * Quem lança os títulos é a rotina `recorrencias` do worker do financeiro (recurrences.job.ts), não a API.
 *
 * Inventário de acesso: fragmento `f3-recorrencias`. Junção: `app.ts` chama
 * `registerFinanceRecurrencesRoutes(app, financeRecurrences)` depois de `registerAccessControl` e de
 * `registerAuditTrailRoutes` (usa `app.access` e `app.auditTrail`).
 */
export type FinanceRecurrencesPluginDependencies = {
  /** Repositório + razão + cadastros + transação. Padrão: Postgres (`app.database`). App de teste: `inMemoryRecurrencesBackend(...)`. */
  backend?: RecurrencesBackend<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  now?: () => Date;
};

type Session = { scope: FinanceScope; actorId: string };
type Permission = 'workspace:data:read' | 'workspace:data:write';

const both = (action: AccessAction): AccessTarget[] => [
  { resource: 'finance_receivables', action },
  { resource: 'finance_payables', action },
];

/* ------------------------------------------------------------------------------------------------
 * Validação (zod estrito: campo desconhecido → 400)
 * ---------------------------------------------------------------------------------------------- */

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.');
const idempotencyKey = z.string().trim().min(8).max(200);
const BP = z.number().int().min(0).max(1000);

const idParams = z.object({ id: UUID }).strict();
const listQuery = z.object({ direction: z.enum(FINANCE_DIRECTIONS).optional(), status: z.enum(RECURRENCE_STATUSES).optional() }).strict();
const allocation = z.object({ categoryId: UUID, costCenterId: UUID.nullable().optional(), amountCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict();
const template = z.object({
  allocations: z.array(allocation).min(1).max(MAX_RECURRENCE_ALLOCATIONS),
  documentNumber: z.string().trim().min(1).max(60).nullable().optional(),
  notes: z.string().max(4000).nullable().optional(),
  fineBp: BP.nullable().optional(),
  interestMonthlyBp: BP.nullable().optional(),
  expectedBankAccountId: UUID.nullable().optional(),
  paymentMethod: z.enum(FINANCE_PAYMENT_METHODS).nullable().optional(),
}).strict();
const end = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('sem_fim') }).strict(),
  z.object({ mode: z.literal('ate_data'), date: DATE }).strict(),
  z.object({ mode: z.literal('n_vezes'), count: z.number().int().min(1).max(MAX_RECURRENCE_COUNT) }).strict(),
]);
const DAY = z.number().int().min(1).max(31);
const DESCRIPTION = z.string().trim().min(1).max(300);
const DAYS_BEFORE = z.number().int().min(0).max(MAX_GENERATE_DAYS_BEFORE);

const createBody = z.object({
  idempotencyKey,
  direction: z.enum(FINANCE_DIRECTIONS),
  partyId: UUID.nullable().optional(),
  description: DESCRIPTION,
  frequency: z.enum(RECURRENCE_FREQUENCIES),
  dayOfMonth: DAY.nullable().optional(),
  startDate: DATE,
  end,
  generateDaysBefore: DAYS_BEFORE.optional(),
  template,
}).strict();
const updateBody = z.object({
  description: DESCRIPTION.optional(),
  partyId: UUID.nullable().optional(),
  dayOfMonth: DAY.nullable().optional(),
  end: end.optional(),
  generateDaysBefore: DAYS_BEFORE.optional(),
  template: template.optional(),
  version: versionSchema('da recorrência').optional(),
}).strict();
const statusBody = z.object({ reason: z.string().trim().min(1).max(500).optional() }).strict();

type TemplateBody = z.infer<typeof template>;

function toTemplate(body: TemplateBody): RecurrenceTemplateInput {
  return {
    allocations: body.allocations.map((line) => ({ categoryId: line.categoryId, costCenterId: line.costCenterId ?? null, amountCents: line.amountCents })),
    ...(body.documentNumber !== undefined ? { documentNumber: body.documentNumber } : {}),
    ...(body.notes !== undefined ? { notes: body.notes } : {}),
    ...(body.fineBp !== undefined ? { fineBp: body.fineBp } : {}),
    ...(body.interestMonthlyBp !== undefined ? { interestMonthlyBp: body.interestMonthlyBp } : {}),
    ...(body.expectedBankAccountId !== undefined ? { expectedBankAccountId: body.expectedBankAccountId } : {}),
    ...(body.paymentMethod !== undefined ? { paymentMethod: body.paymentMethod } : {}),
  };
}

const toEnd = (value: z.infer<typeof end>): RecurrenceEnd => value;

/* ------------------------------------------------------------------------------------------------
 * Documentação OpenAPI (o esquema Fastify só descreve; quem valida é o zod, depois do acesso)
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
        type: 'object',
        required: ['code', 'message'],
        additionalProperties: true,
        properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', 'RECURRENCE_PATCH_EMPTY', 'RECURRENCE_VERSION_REQUIRED'], 'Pedido inválido (campo fora do formato, campo desconhecido, nada para alterar ou valor mudado sem a versão lida)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'FINANCE_SCOPE_DENIED', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
  'O perfil de acesso não permite a ação, ou o rateio/conta está fora do escopo');
const E404 = errorEnvelope(404, ['RECURRENCE_NOT_FOUND'], 'Recorrência não encontrada nesta empresa (ou fora do que o perfil vê)');
const E409 = errorEnvelope(409, ['RECURRENCE_ENDED', 'RECURRENCE_STATUS_INVALID', 'RECURRENCE_CHANGED'], 'Conflito com a situação da recorrência, ou ela mudou desde a versão lida');
const E422 = errorEnvelope(422, ['RECURRENCE_INVALID', 'RECURRENCE_NO_OCCURRENCE', 'RECURRENCE_REF_INVALID', 'FINANCE_CONSUMER_FINE_LIMIT', 'IDEMPOTENCY_KEY_REUSED'],
  'Regra inválida, referência de outra empresa, multa acima de 2 % para pessoa física ou chave reutilizada');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');

const security = [{ bearerAuth: [] }];
const tags = ['Finance'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;
const write = { 200: ok('Recorrência'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
const RULE_NOTE = 'frequency: mensal | semanal | quinzenal | anual; dayOfMonth (1 a 31) só no mensal e no anual (no mês curto cai no último dia); end: { mode: sem_fim } | { mode: ate_data, date } | { mode: n_vezes, count (1 a 1000) }; generateDaysBefore (0 a 60, padrão 5); template: { allocations: [{ categoryId (receita a receber, despesa a pagar), costCenterId?, amountCents }], documentNumber?, notes?, fineBp?, interestMonthlyBp?, expectedBankAccountId?, paymentMethod? }. Cada ocorrência vira um título (origem recorrencia, uma parcela com o total do rateio) gerado pela rotina recorrencias do worker.';

const schemas = {
  list: { tags, security, summary: 'Lista as recorrências', description: 'Query: direction (receber | pagar), status (ativa | pausada | encerrada). Só as que o perfil vê ("só os seus", centro de custo de todo o rateio, conta esperada); partial: true quando a visão é restrita. Exige ver contas a receber OU a pagar (com direction, aquela).', response: { 200: ok('Recorrências'), 400: E400, 401: E401, 403: E403 } },
  create: { tags, security, summary: 'Cria recorrência (idempotente)', description: `Corpo { idempotencyKey, direction, partyId?, description, frequency, dayOfMonth?, startDate (até 1 ano para trás), end, generateDaysBefore?, template }. ${RULE_NOTE} Mesma chave e mesmo corpo → 200 com a mesma; corpo diferente → 422 IDEMPOTENCY_KEY_REUSED. Exige criar na direção do corpo.`, response: { ...write, 201: ok('Recorrência criada') } },
  get: { tags, security, params, summary: 'Recorrência (com as ocorrências geradas)', description: 'Exige ver a direção da recorrência; fora do que o perfil vê → 404.', response: { 200: ok('Recorrência'), 400: E400, 401: E401, 403: E403, 404: E404 } },
  update: { tags, security, params, summary: 'Altera recorrência', description: `Corpo { description?, partyId?, dayOfMonth?, end?, generateDaysBefore?, template?, version? }; template exige version (campo version da recorrência lida; sem ela 400 RECURRENCE_VERSION_REQUIRED) e, se a recorrência mudou desde então, 409 RECURRENCE_CHANGED (details.changedBy e details.current); vale para as próximas ocorrências (os títulos já gerados não mudam). ${RULE_NOTE} N vezes abaixo do que já passou → 422; com o fim alcançado, encerra. Encerrada → 409 RECURRENCE_ENDED.`, response: write },
  pause: { tags, security, params, summary: 'Pausa recorrência', description: 'Corpo { reason? }. Só a ativa (senão 409). Pausada não gera títulos.', response: write },
  resume: { tags, security, params, summary: 'Retoma recorrência', description: 'Corpo { reason? }. Só a pausada (senão 409). As ocorrências que venceram enquanto parada são puladas (skippedCount).', response: write },
  end: { tags, security, params, summary: 'Encerra recorrência', description: 'Corpo { reason? }. Final: encerrada não muda mais (409). Os títulos já gerados continuam.', response: write },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Acesso e sessão
 * ---------------------------------------------------------------------------------------------- */

function sessionOf(request: FastifyRequest, permission: Permission): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

/** Barreiras antes do corpo: sessão → empresa → RBAC → perfil. */
const accessFirst = {
  list: () => async (request: FastifyRequest) => {
    sessionOf(request, 'workspace:data:read');
    const direction = (request.query as { direction?: unknown } | undefined)?.direction;
    if (direction === 'receber') await requireAccess(request, { resource: 'finance_receivables', action: 'view' });
    else if (direction === 'pagar') await requireAccess(request, { resource: 'finance_payables', action: 'view' });
    else await requireAnyAccess(request, both('view'));
  },
  any: (action: AccessAction) => async (request: FastifyRequest) => {
    sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
    await requireAnyAccess(request, both(action));
  },
};

async function effectiveAccess(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server?.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerFinanceRecurrencesRoutes(app: FastifyInstance, dependencies: FinanceRecurrencesPluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresRecurrencesBackend(app.database) as RecurrencesBackend<unknown>);
  const service = new RecurrencesService<unknown>({ backend, ...(dependencies.now ? { now: dependencies.now } : {}) });
  const sink = dependencies.audit ?? auditSinkOf(app);

  /** Contexto da requisição: o gravador da trilha fica PRESO a ela (quem, IP, id da requisição). */
  const contextOf = async (request: FastifyRequest, permission: Permission): Promise<RecurrenceContext> => {
    const session = sessionOf(request, permission);
    const access = await effectiveAccess(request);
    const hook = auditHook(request, sink);
    return {
      ...session,
      access,
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event as Parameters<typeof hook>[0][number]], transaction);
      },
    };
  };
  const idOf = (request: FastifyRequest) => idParams.parse(request.params ?? {}).id;
  const r = accessFirst;

  app.get('/api/finance/recurrences', { schema: { ...schemas.list, ...documentQuery(listQuery) }, preValidation: r.list() }, async (request) => {
    const query = listQuery.parse(request.query ?? {});
    const context = await contextOf(request, 'workspace:data:read');
    return successResponse(await service.list(context, { ...(query.direction ? { direction: query.direction } : {}), ...(query.status ? { status: query.status } : {}) }), request.id);
  });

  app.post('/api/finance/recurrences', { schema: schemas.create, preValidation: r.any('create') }, async (request, reply) => {
    const body = createBody.parse(request.body);
    const context = await contextOf(request, 'workspace:data:write');
    const result = await service.create(context, {
      idempotencyKey: body.idempotencyKey,
      direction: body.direction,
      ...(body.partyId !== undefined ? { partyId: body.partyId } : {}),
      description: body.description,
      frequency: body.frequency,
      ...(body.dayOfMonth !== undefined ? { dayOfMonth: body.dayOfMonth } : {}),
      startDate: body.startDate,
      end: toEnd(body.end),
      ...(body.generateDaysBefore !== undefined ? { generateDaysBefore: body.generateDaysBefore } : {}),
      template: toTemplate(body.template),
    });
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ recurrence: result.recurrence }, request.id));
  });

  app.get('/api/finance/recurrences/:id', { schema: { ...schemas.get, ...documentParams(idParams) }, preValidation: r.any('view') }, async (request) => {
    const id = idOf(request);
    const context = await contextOf(request, 'workspace:data:read');
    return successResponse({ recurrence: await service.get(context, id) }, request.id);
  });

  app.patch('/api/finance/recurrences/:id', { schema: schemas.update, preValidation: r.any('edit') }, async (request) => {
    const id = idOf(request);
    const body = updateBody.parse(request.body ?? {});
    const context = await contextOf(request, 'workspace:data:write');
    const recurrence = await service.update(context, id, {
      ...(body.description !== undefined ? { description: body.description } : {}),
      ...(body.partyId !== undefined ? { partyId: body.partyId } : {}),
      ...(body.dayOfMonth !== undefined ? { dayOfMonth: body.dayOfMonth } : {}),
      ...(body.end !== undefined ? { end: toEnd(body.end) } : {}),
      ...(body.generateDaysBefore !== undefined ? { generateDaysBefore: body.generateDaysBefore } : {}),
      ...(body.template !== undefined ? { template: toTemplate(body.template) } : {}),
      ...(body.version !== undefined ? { version: body.version } : {}),
    });
    return successResponse({ recurrence }, request.id);
  });

  const changeStatus = (action: 'pause' | 'resume' | 'end') => async (request: FastifyRequest) => {
    const id = idOf(request);
    const body = statusBody.parse(request.body ?? {});
    const context = await contextOf(request, 'workspace:data:write');
    const input = body.reason === undefined ? {} : { reason: body.reason };
    const recurrence = action === 'pause' ? await service.pause(context, id, input)
      : action === 'resume' ? await service.resume(context, id, input) : await service.end(context, id, input);
    return successResponse({ recurrence }, request.id);
  };
  app.post('/api/finance/recurrences/:id/pause', { schema: schemas.pause, preValidation: r.any('edit') }, changeStatus('pause'));
  app.post('/api/finance/recurrences/:id/resume', { schema: schemas.resume, preValidation: r.any('edit') }, changeStatus('resume'));
  app.post('/api/finance/recurrences/:id/end', { schema: schemas.end, preValidation: r.any('edit') }, changeStatus('end'));
}
