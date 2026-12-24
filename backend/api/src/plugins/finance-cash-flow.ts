import { z } from 'zod';

import { requireAccess, requireAnyAccess } from '../access-control/require-access.js';
import { businessTimeZoneOf } from '../companies/business-time-zone.js';
import { successResponse } from '../core/responses.js';
import { CashFlowService, MAX_CASH_FLOW_ACCOUNTS, postgresCashFlowBackend } from '../finance/cash-flow/index.js';
import { titleVisibilities } from '../finance/ledger/title-visibility.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { businessToday } from '../../../shared/src/finance.js';
import { documentQuery, documentParams } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { BusinessTimeZoneSource } from '../companies/business-time-zone.js';
import type { CashFlowBackend, CashFlowVisibility } from '../finance/cash-flow/index.js';
import type { TitleVisibility } from '../finance/ledger/ledger.types.js';
import type { FinanceScope } from '../finance/setup/setup.repository.js';

/**
 * F3-B6: saldos e fluxo de caixa (diário e mensal, previsto × realizado), só do razão e das parcelas.
 *
 *   GET /api/finance/balances?date                                   saldo por conta na data (padrão: hoje em Brasília)
 *   GET /api/finance/cash-flow?from&to&granularity&bankAccountIds     fluxo por dia ou mês, com a conferência do razão
 *   GET /api/finance/bank-accounts/:id/ledger?from&to&page&pageSize  F3-FIX11: extrato do razão da conta (saldo corrido = /balances)
 *
 * Acesso (padrão de rota da F2/F3, tudo no `preValidation`, antes da query): sessão (401) → empresa ativa
 * da sessão → RBAC `workspace:data:read` → perfil: contas bancárias: ver E (contas a receber: ver OU contas
 * a pagar: ver) (403 ACCESS_*) → zod (400) → serviço numa transação da empresa (RLS) → `successResponse`.
 * O que a pessoa vê (visão de títulos da B5 por direção): escopo de conta e de centro do perfil, "só os
 * seus" por direção e só as direções com `view`; o que ficou de fora → `partial: true` (a tela avisa).
 * Só leitura: não grava trilha.
 *
 * Inventário de acesso: fragmento `f3-fluxo`. Junção: `app.ts` chama `registerFinanceCashFlowRoutes(app)`
 * depois de `registerAccessControl` (usa `app.access`).
 */
export type FinanceCashFlowPluginDependencies = {
  /** Leituras + transação. Padrão: Postgres (`app.database`, dz23_app no escopo da empresa). App de teste: `inMemoryCashFlowBackend()`. */
  backend?: CashFlowBackend<unknown>;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.');
const DAY_OR_MONTH = z.string().regex(/^\d{4}-\d{2}(-\d{2})?$/u, 'Use AAAA-MM-DD (ou AAAA-MM no fluxo mensal).');
const ACCOUNT_LIST = z.string().max(MAX_CASH_FLOW_ACCOUNTS * 37).transform((value, context) => {
  const ids = [...new Set(value.split(',').map((id) => id.trim().toLowerCase()).filter((id) => id.length > 0))];
  if (ids.length === 0 || ids.length > MAX_CASH_FLOW_ACCOUNTS || ids.some((id) => !UUID.test(id))) {
    context.addIssue({ code: 'custom', message: `bankAccountIds: de 1 a ${MAX_CASH_FLOW_ACCOUNTS} ids de conta (UUID) separados por vírgula.` });
    return z.NEVER;
  }
  return ids;
});

const balancesQuery = z.object({ date: DATE.optional() }).strict();
/* F3-FIX11: extrato do razão da conta. Padrão: do dia 1º do mês até hoje (fuso de Brasília). */
const ledgerParams = z.object({ id: z.string().max(100) }).strict();
const ledgerQuery = z.object({
  from: DATE.optional(),
  to: DATE.optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(100),
}).strict();
const ledgerSchema = {
  tags: ['finance'], security: [{ bearerAuth: [] }],
  summary: 'Extrato do razão da conta: movimentos de caixa com saldo corrido',
  description: 'Filtros: from, to (AAAA-MM-DD; padrão: do dia 1º do mês até hoje; até 400 dias), page, pageSize (1–500). Resposta { account, from, to, openingBalanceCents, '
    + 'accountOpening ({ on, amountCents } se a conta abriu no período), items: [{ entryId, on, amountCents (com sinal), kind (baixa|estorno|transferencia|…), description, '
    + 'documentId, installmentId, settlementId, transferId, createdAt, runningBalanceCents }], total, page, pageSize, periodCents, closingBalanceCents, partial }. '
    + 'O fechamento bate com GET /api/finance/balances?date=<to> (mesma visibilidade). Conta fora do escopo do perfil → 404. Exige contas bancárias: ver E (a receber: ver OU a pagar: ver).',
  params: { type: 'object', properties: { id: { type: 'string', description: 'UUID da conta' } } },
  querystring: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' }, page: { type: 'string' }, pageSize: { type: 'string' } } },
  response: { 200: { description: 'Extrato do razão da conta', type: 'object', additionalProperties: true } },
} as const;
const cashFlowQuery = z.object({
  from: DAY_OR_MONTH,
  to: DAY_OR_MONTH,
  granularity: z.enum(['dia', 'mes']),
  bankAccountIds: ACCOUNT_LIST.optional().describe('Ids de conta bancária separados por vírgula.'),
}).strict();

/* ------------------------------------------------------------------------------------------------
 * Documentação OpenAPI (o esquema só descreve; quem valida é o zod, depois do acesso)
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
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (data fora do formato, visão diferente de dia/mes ou campo desconhecido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'CASH_FLOW_NOTHING_VISIBLE'],
  'O perfil não vê contas bancárias ou não vê títulos');
const E404 = errorEnvelope(404, ['CASH_FLOW_ACCOUNT_NOT_FOUND'], 'Conta pedida no filtro não existe nesta empresa ou está fora do escopo do perfil');
const E422 = errorEnvelope(422, ['CASH_FLOW_INVALID', 'CASH_FLOW_RANGE_TOO_LARGE'], 'Período inválido ou grande demais (até 400 dias no diário e 36 meses no mensal)');
const security = [{ bearerAuth: [] }];
const tags = ['Finance'];
const ACCESS_NOTE = 'Exige contas bancárias: ver E (contas a receber: ver OU contas a pagar: ver). Escopo de conta/centro, "só os seus" e direção sem visão somam só o visível e devolvem partial: true.';

const schemas = {
  balances: {
    tags, security, summary: 'Saldo de cada conta numa data (saldo inicial + razão de caixa)',
    description: `Query: date (AAAA-MM-DD; padrão hoje em Brasília). Resposta { accounts: [{ bankAccountId, name, kind, balanceCents, asOf, lastEntryAt }], totalCents, partial }. ${ACCESS_NOTE}`,
    response: { 200: ok('Saldos'), 400: E400, 401: E401, 403: E403, 422: E422 },
  },
  cashFlow: {
    tags, security, summary: 'Fluxo de caixa diário ou mensal, previsto × realizado, conferido com o razão',
    description: 'Query: from, to (AAAA-MM-DD; no mensal também AAAA-MM), granularity (dia|mes), bankAccountIds (ids separados por vírgula). '
      + 'Resposta { granularity, from, to, rows: [{ period, openingCents, realizedInCents, realizedOutCents, plannedInCents, plannedOutCents, '
      + 'closingRealizedCents, closingProjectedCents }], overdue: { inCents, outCents }, partial, ledgerCheck: { ledgerCashCents, differenceCents } }. '
      + `Previsto pelo vencimento ajustado ao próximo dia útil; vencidas antes de hoje em overdue. ${ACCESS_NOTE}`,
    response: { 200: ok('Fluxo de caixa'), 400: E400, 401: E401, 403: E403, 404: E404, 422: E422 },
  },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Acesso e visibilidade
 * ---------------------------------------------------------------------------------------------- */

function sessionOf(request: FastifyRequest): { scope: FinanceScope } {
  requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, 'workspace:data:read', { ...scope, scope: 'company' });
  return { scope };
}

/** Barreiras antes da query: sessão → empresa → RBAC → contas: ver → ver a receber OU a pagar. */
async function accessFirst(request: FastifyRequest): Promise<void> {
  sessionOf(request);
  await requireAccess(request, { resource: 'bank_accounts', action: 'view' });
  await requireAnyAccess(request, [{ resource: 'finance_receivables', action: 'view' }, { resource: 'finance_payables', action: 'view' }]);
}

/**
 * Visão de títulos (B5, `titleVisibilities`) por direção para o fluxo: a MESMA regra da API de títulos
 * (dono vê tudo; "só os seus" quando toda concessão de ver é ownOnly; escopo de conta e de centro do
 * perfil, malformado → nada). Direção sem `view` fica de fora; sem nenhuma direção, listas vazias.
 */
async function visibilityOf(request: FastifyRequest): Promise<CashFlowVisibility> {
  const service = request.server?.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  const titles = titleVisibilities(request.actor?.id ?? '', await service.forRequest(request));
  const directions: CashFlowVisibility['directions'] = {};
  let scopes: TitleVisibility | null = null;
  for (const direction of ['receber', 'pagar'] as const) {
    const visible = titles[direction];
    if (!visible) continue;
    directions[direction] = visible.ownerId === undefined ? {} : { ownerId: visible.ownerId };
    scopes ??= visible;
  }
  return { bankAccountIds: scopes?.bankAccountIds ?? [], costCenterIds: scopes?.costCenterIds ?? [], directions };
}

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerFinanceCashFlowRoutes(app: FastifyInstance, dependencies: FinanceCashFlowPluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresCashFlowBackend(app.database) as CashFlowBackend<unknown>);
  const service = new CashFlowService({ repository: backend.repository, ...(backend.now ? { now: backend.now } : {}) });
  // F4-H5 (F3 B1): o "hoje" padrão do saldo e do razão da conta é o da EMPRESA (fuso dela, na transação da consulta).
  const todayIn = async (tx: unknown, scope: FinanceScope) =>
    businessToday(backend.now?.() ?? new Date(), await businessTimeZoneOf(backend.repository as BusinessTimeZoneSource<unknown>, tx, scope));

  app.get('/api/finance/balances', { schema: { ...schemas.balances, ...documentQuery(balancesQuery) }, preValidation: accessFirst }, async (request) => {
    const { scope } = sessionOf(request);
    const query = balancesQuery.parse(request.query ?? {});
    const visibility = await visibilityOf(request);
    const result = await backend.transaction(scope, async (tx) => service.balances(tx, scope, visibility, { date: query.date ?? await todayIn(tx, scope) }));
    return successResponse(result, request.id);
  });

  // F3-FIX11: mesma barreira e mesma visibilidade do saldo (o fechamento bate com /balances).
  app.get('/api/finance/bank-accounts/:id/ledger', { schema: { ...ledgerSchema, ...documentQuery(ledgerQuery), ...documentParams(ledgerParams) }, preValidation: accessFirst }, async (request) => {
    const { scope } = sessionOf(request);
    const { id } = ledgerParams.parse(request.params ?? {});
    const query = ledgerQuery.parse(request.query ?? {});
    const visibility = await visibilityOf(request);
    const result = await backend.transaction(scope, async (tx) => {
      const to = query.to ?? await todayIn(tx, scope);
      const from = query.from ?? `${to.slice(0, 8)}01`;
      return service.accountLedger(tx, scope, visibility, { accountId: id, from, to, page: query.page, pageSize: query.pageSize });
    });
    return successResponse(result, request.id);
  });

  app.get('/api/finance/cash-flow', { schema: { ...schemas.cashFlow, ...documentQuery(cashFlowQuery) }, preValidation: accessFirst }, async (request) => {
    const { scope } = sessionOf(request);
    const query = cashFlowQuery.parse(request.query ?? {});
    const visibility = await visibilityOf(request);
    const report = await backend.transaction(scope, (tx) => service.cashFlow(tx, scope, visibility, {
      from: query.from, to: query.to, granularity: query.granularity, ...(query.bankAccountIds ? { bankAccountIds: query.bankAccountIds } : {}),
    }));
    return successResponse(report, request.id);
  });
}
