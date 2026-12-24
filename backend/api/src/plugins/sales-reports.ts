import { z } from 'zod';

import { DEFAULT_BUSINESS_TIME_ZONE, businessToday } from '../../../shared/src/business-date.js';
import { decideAccess } from '../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage } from '../access-control/require-access.js';
import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import { successResponse } from '../core/responses.js';
import { drizzleCreditChecksStore } from '../credit/index.js';
import { LEDGER_PARTY_RECEIVABLE_FILTERS, createLedgerReceivablesAdapter } from '../finance/ledger-receivables.adapter.js';
import { DrizzlePartiesRepository, partyNotFound } from '../parties/index.js';
import { DrizzlePricingRepository } from '../pricing/index.js';
import { partiesAccessFirst } from '../routes/parties/parties.handlers.js';
import { decidePartyView } from '../routes/parties/party-access.js';
import { salesAccessFirst } from '../routes/sales/sales.handlers.js';
import {
  PartySummaryService,
  SALES_REPORT_GROUPS,
  SALES_REPORT_KINDS,
  SalesReportService,
  canSeeAllReceivables,
  salesReportCsv,
} from '../sales-reports/index.js';
import { salesListScope } from '../sales/sales-access.js';
import { DrizzleSalesRepository } from '../sales/sales.repository.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { documentQuery, documentParams } from './openapi-request-body.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../access-control/access.types.js';
import type { LedgerPartyReceivablesReader as PartyReceivablesReader } from '../finance/ledger-receivables.adapter.js';
import type { Party } from '../parties/index.js';
import type { PartySummaryReaders, PartySummarySalesAccess, SalesReportQuery, SalesReportReaders, SalesReportViewer } from '../sales-reports/index.js';
import type { ReceivablesPort } from '../sales/sales.ports.js';
import type { SalesScope } from '../sales/sales.types.js';

export type SalesReportsPluginDependencies = {
  /** Estado das parcelas e valor em aberto (F3-C1: `LedgerReceivablesAdapter`, o mesmo das vendas). Obrigatório. */
  receivables: Pick<ReceivablesPort<unknown>, 'statusForSale' | 'openAmountForParty'>;
  /** Documentos de venda. Sem ele: Postgres (`DrizzleSalesRepository`). App de teste: o repositório do `inMemorySalesStore()` das vendas. */
  sales?: SalesReportReaders['sales'];
  /** Pessoas (rótulo do cliente e acesso ao resumo). Sem ele: Postgres. App de teste: o das pessoas em memória. */
  parties?: { get(scope: SalesScope, id: string): Promise<Party | null> };
  /** Vendedores (rótulo do agrupamento por vendedor). Sem ele: Postgres. */
  salespeople?: SalesReportReaders['salespeople'];
  /**
   * F2-FIX7: títulos a receber da pessoa (ficha). Sem ele: o próprio `receivables`, se souber listar
   * (`LedgerReceivablesAdapter`); senão o adaptador do razão no Postgres (`createLedgerReceivablesAdapter`).
   */
  partyReceivables?: PartyReceivablesReader;
  /** Consultas de crédito (data da última). Sem ele: Postgres. */
  creditChecks?: PartySummaryReaders['creditChecks'];
  now?: () => Date;
  /** Dia fixo (AAAA-MM-DD) do período padrão, para teste. Sem ele: o dia de agora no fuso da EMPRESA (com `sales` em memória, America/Sao_Paulo). */
  today?: () => string;
};

/**
 * F2-C8: relatório de vendas e resumo do cliente (só leitura, nenhuma escrita nem auditoria).
 *
 *   GET /api/sales/reports/summary?from=&to=&groupBy=dia|mes|vendedor|cliente|item&kind=venda   sales: ver
 *   GET /api/sales/reports/summary.csv  (mesma consulta; BOM, `;`, cabeçalho fixo)               sales: ver
 *   GET /api/parties/:id/summary        (vendas, em aberto, vencido, orçamentos, crédito)         ver a pessoa
 *   GET /api/parties/:id/receivables    (F2-FIX7: títulos a receber da pessoa, paginados)         recebíveis livres + ver a pessoa
 *
 * Sem período: o mês corrente até hoje (no fuso da empresa). Regras em `sales-reports/`; acesso no fragmento
 * `f2-relatorios-vendas`. Junção: `app.ts` chama `registerSalesReportsRoutes(app, { receivables, ... })`
 * depois de `registerSalesRoutes` (usa `app.access`), com os mesmos repositórios das vendas, pessoas e
 * consultas de crédito do app (no app de teste, os em memória).
 */
export async function registerSalesReportsRoutes(app: FastifyInstance, dependencies: SalesReportsPluginDependencies): Promise<void> {
  if (!dependencies?.receivables) throw new Error('SALES_REPORTS_RECEIVABLES_REQUIRED');
  const parties = dependencies.parties ?? new DrizzlePartiesRepository(app.database);
  const sales = dependencies.sales ?? new DrizzleSalesRepository(app.database);
  const today = async (scope: SalesScope): Promise<string> => dependencies.today?.() ?? businessToday(dependencies.now?.() ?? new Date(),
    dependencies.sales ? DEFAULT_BUSINESS_TIME_ZONE : await app.database.withTenantScope(scope, (tx) => readCompanyTimeZone(tx, scope)));
  const reports = new SalesReportService({
    sales,
    receivables: dependencies.receivables,
    parties,
    salespeople: dependencies.salespeople ?? new DrizzlePricingRepository(app.database),
    ...(dependencies.now ? { now: dependencies.now } : {}),
  });
  const summaries = new PartySummaryService({
    sales,
    receivables: dependencies.receivables,
    creditChecks: dependencies.creditChecks ?? drizzleCreditChecksStore(app.database),
  });
  const partyReceivables = dependencies.partyReceivables
    ?? (hasListForParty(dependencies.receivables) ? dependencies.receivables : createLedgerReceivablesAdapter(app.database));
  const routeDependencies: RouteDependencies = { reports, summaries, parties, today, partyReceivables };

  app.get('/api/sales/reports/summary', { schema: { ...salesReportRouteSchema, ...documentQuery(salesReportQuerySchema) }, preValidation: salesAccessFirst('view') },
    async (request) => handleSalesReport(request, routeDependencies));
  app.get('/api/sales/reports/summary.csv', { schema: { ...salesReportCsvRouteSchema, ...documentQuery(salesReportQuerySchema) }, preValidation: salesAccessFirst('view') },
    async (request, reply) => handleSalesReportCsv(request, reply, routeDependencies));
  app.get('/api/parties/:id/summary', { schema: { ...partySummaryRouteSchema, ...documentQuery(companyQuerySchema), ...documentParams(partyIdParamsSchema) }, preValidation: partiesAccessFirst('view') },
    async (request) => handlePartySummary(request, routeDependencies));
  // F2-FIX7: fragmento próprio `f2-recebiveis-pessoa`.
  app.get('/api/parties/:id/receivables', { schema: { ...partyReceivablesRouteSchema, ...documentQuery(partyReceivablesQuerySchema), ...documentParams(partyIdParamsSchema) }, preValidation: partiesAccessFirst('view') },
    async (request) => handlePartyReceivables(request, routeDependencies));
}

function hasListForParty(value: unknown): value is PartyReceivablesReader {
  return typeof value === 'object' && value !== null && typeof (value as { listForParty?: unknown }).listForParty === 'function';
}

/* ------------------------------------------------------------------------------------------------
 * Tratadores. Ordem (padrão de rota F2): sessão → empresa da sessão → RBAC (workspace:data:read) →
 * perfil (no `preValidation`, antes da consulta) → zod → leitura → resposta.
 * ---------------------------------------------------------------------------------------------- */

type RouteDependencies = {
  reports: SalesReportService;
  summaries: PartySummaryService;
  parties: NonNullable<SalesReportsPluginDependencies['parties']>;
  today: (scope: SalesScope) => Promise<string>;
  partyReceivables: PartyReceivablesReader;
};

function isRealDate(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Data no formato AAAA-MM-DD.').refine(isRealDate, 'Data que não existe no calendário.');
const companyId = z.string().max(200).optional();

export const salesReportQuerySchema = z.object({
  companyId,
  from: DATE.optional(),
  to: DATE.optional(),
  groupBy: z.enum(SALES_REPORT_GROUPS).default('dia'),
  kind: z.enum(SALES_REPORT_KINDS).default('venda'),
}).strict();

const companyQuerySchema = z.object({ companyId }).strict();
const partyIdParamsSchema = z.object({ id: z.string().max(100) }).strict();
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function queryObject(request: FastifyRequest): Record<string, unknown> {
  return typeof request.query === 'object' && request.query !== null ? request.query as Record<string, unknown> : {};
}

/** Empresa ATIVA da sessão (`?companyId` de outra: 403) + RBAC de leitura. */
function sessionScope(request: FastifyRequest): SalesScope {
  requireAuthentication(request);
  const requested = queryObject(request).companyId;
  const requestedCompany = typeof requested === 'string' && requested.trim() !== '' ? requested.trim() : undefined;
  const scope = resolveWorkspaceRecordScope(request.membershipContext, requestedCompany);
  requirePermission(request, 'workspace:data:read', { ...scope, scope: 'company' });
  return { tenantId: scope.tenantId, companyId: scope.companyId };
}

async function effectiveAccess(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

type ReportRequest = { scope: SalesScope; query: SalesReportQuery; viewer: SalesReportViewer };

async function reportRequest(request: FastifyRequest, dependencies: RouteDependencies): Promise<ReportRequest> {
  const scope = sessionScope(request);
  const parsed = salesReportQuerySchema.parse(queryObject(request));
  const actorId = requireAuthentication(request).id;
  const access = await effectiveAccess(request);
  const listScope = salesListScope(actorId, access);
  if (listScope.mode === 'denied') throw new AccessDeniedError(listScope.code, accessDeniedMessage(listScope.code, listScope.target));
  const today = parsed.to ?? await dependencies.today(scope);
  const to = parsed.to ?? (parsed.from !== undefined && parsed.from > today ? parsed.from : today);
  const from = parsed.from ?? `${to.slice(0, 7)}-01`;
  return {
    scope,
    query: { from, to, groupBy: parsed.groupBy, kind: parsed.kind },
    viewer: {
      ...(listScope.mode === 'own' ? { ownerIds: [listScope.ownerId] } : {}),
      canSeeReceivables: canSeeAllReceivables(actorId, access),
    },
  };
}

export async function handleSalesReport(request: FastifyRequest, dependencies: RouteDependencies) {
  const { scope, query, viewer } = await reportRequest(request, dependencies);
  return successResponse(await dependencies.reports.summary(scope, query, viewer), request.id);
}

export async function handleSalesReportCsv(request: FastifyRequest, reply: FastifyReply, dependencies: RouteDependencies) {
  const { scope, query, viewer } = await reportRequest(request, dependencies);
  const report = await dependencies.reports.summary(scope, query, viewer);
  return reply
    .header('content-type', 'text/csv; charset=utf-8')
    .header('content-disposition', `attachment; filename="vendas-${report.from}-a-${report.to}.csv"`)
    .header('cache-control', 'no-store')
    .send(salesReportCsv(report));
}

export async function handlePartySummary(request: FastifyRequest, dependencies: RouteDependencies) {
  const scope = sessionScope(request);
  companyQuerySchema.parse(queryObject(request));
  const { id } = partyIdParamsSchema.parse(request.params);
  const actorId = requireAuthentication(request).id;
  const access = await effectiveAccess(request);
  // Inexistente, de outra empresa, fora do formato ou que quem pede não vê: o mesmo 404.
  if (!UUID_PATTERN.test(id)) throw partyNotFound();
  const party = await dependencies.parties.get(scope, id.toLowerCase());
  if (!party || !decidePartyView(actorId, access, party).allowed) throw partyNotFound();

  const listScope = salesListScope(actorId, access);
  const salesAccess: PartySummarySalesAccess = listScope.mode === 'all' ? { mode: 'all' }
    : listScope.mode === 'own' ? { mode: 'own', ownerId: listScope.ownerId } : { mode: 'none' };
  const summary = await dependencies.summaries.summary(scope, { id: party.id, creditStatus: party.creditStatus, anonymizedAt: party.anonymizedAt ?? null }, {
    sales: salesAccess,
    receivables: canSeeAllReceivables(actorId, access),
    creditChecks: decideAccess(actorId, access, { resource: 'credit_checks', action: 'view', record: { ownerId: party.ownerId } }).allowed,
  });
  return successResponse(summary, request.id);
}

const PAGE = z.coerce.number().int().min(1).max(10_000);
export const partyReceivablesQuerySchema = z.object({
  companyId,
  status: z.enum(LEDGER_PARTY_RECEIVABLE_FILTERS).optional(),
  page: PAGE.default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
}).strict();

/**
 * F2-FIX7: 403 de quem não vê TODAS as contas a receber, ANTES de ler a pessoa (não revela se ela
 * existe). O código diz o motivo: sem `view` (ACTION_DENIED), só os seus (OWN_ONLY) ou perfil
 * limitado a conta/centro de custo (SCOPE_DENIED).
 */
function receivablesDenied(actorId: string, access: EffectiveAccess): AccessDeniedError {
  const target = { resource: 'finance_receivables', action: 'view' } as const;
  const decision = decideAccess(actorId, access, target);
  if (!decision.allowed) return new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, target));
  const free = access.grants.some((grant) => grant.resource === 'finance_receivables' && grant.actions.includes('view') && grant.ownOnly !== true);
  if (!free) return new AccessDeniedError('ACCESS_OWN_ONLY', 'Os títulos a receber de um cliente só aparecem para quem vê todas as contas a receber. Peça acesso ao dono ou a um administrador.');
  return new AccessDeniedError('ACCESS_SCOPE_DENIED', 'Os títulos a receber de um cliente só aparecem para quem vê todas as contas a receber, sem limite de conta bancária ou centro de custo. Peça acesso ao dono ou a um administrador.');
}

export async function handlePartyReceivables(request: FastifyRequest, dependencies: RouteDependencies) {
  const scope = sessionScope(request);
  const actorId = requireAuthentication(request).id;
  const access = await effectiveAccess(request);
  if (!canSeeAllReceivables(actorId, access)) throw receivablesDenied(actorId, access);
  const query = partyReceivablesQuerySchema.parse(queryObject(request));
  const { id } = partyIdParamsSchema.parse(request.params);
  // Inexistente, de outra empresa, fora do formato ou que quem pede não vê: o mesmo 404.
  if (!UUID_PATTERN.test(id)) throw partyNotFound();
  const party = await dependencies.parties.get(scope, id.toLowerCase());
  if (!party || !decidePartyView(actorId, access, party).allowed) throw partyNotFound();
  const page = await dependencies.partyReceivables.listForParty(scope, party.id, {
    ...(query.status ? { status: query.status } : {}),
    page: query.page,
    pageSize: query.pageSize,
  });
  return successResponse({ items: page.items, total: page.total, page: query.page, pageSize: query.pageSize }, request.id);
}

/* ------------------------------------------------------------------------------------------------
 * OpenAPI (só documentação; o zod do tratador é quem valida, depois do perfil)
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
const security = [{ bearerAuth: [] }];
const date = { type: 'string', description: 'AAAA-MM-DD' } as const;

const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Consulta inválida: data fora do formato ou do calendário, agrupamento ou tipo desconhecido');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403Sales = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite ver vendas (sales.view)');
const E403Party = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite ver clientes nem fornecedores');
const E404 = errorEnvelope(404, ['PARTY_NOT_FOUND'], 'Cadastro não encontrado (ou de outra empresa, ou que o perfil não vê)');
const E422 = errorEnvelope(422, ['SALES_REPORT_PERIOD_INVALID', 'SALES_REPORT_PERIOD_TOO_LONG', 'SALES_REPORT_TOO_LARGE'], 'Período invertido, maior que 366 dias ou com vendas demais (escolha um período menor)');

const reportQueryDoc = {
  type: 'object',
  properties: {
    companyId: { type: 'string' },
    from: date,
    to: date,
    groupBy: { type: 'string', enum: [...SALES_REPORT_GROUPS] },
    kind: { type: 'string', enum: [...SALES_REPORT_KINDS] },
  },
} as const;

const reportDescription = 'Só vendas confirmadas do período (data de emissão; sem período, o mês corrente até hoje). '
  + 'totals: count, grossCents (líquido + desconto), discountCents, netCents, averageTicketCents, receivableOpenCents, receivedCents; '
  + 'groups: { key, label, count, netCents } por dia, mês, vendedor, cliente ou item (item: linha − desconto rateado, sem frete); '
  + 'reconciliation: { salesNetCents, receivablesCents, differenceCents } (deve ser 0; diferente de 0 é alerta). '
  + 'Exige sales.view; "só os seus" soma só as vendas do dono. Recebíveis só com finance_receivables.view livre; senão null e restricted: true.';

export const salesReportRouteSchema = {
  tags: ['sales'], security,
  summary: 'Relatório de vendas por período, agrupado e reconciliado com as contas a receber',
  description: reportDescription,
  querystring: reportQueryDoc,
  response: { 200: ok('{ from, to, groupBy, kind, totals, groups, reconciliation, restricted, generatedAt, source }'), 400: E400, 401: E401, 403: E403Sales, 422: E422 },
} as const;

export const salesReportCsvRouteSchema = {
  tags: ['sales'], security,
  summary: 'Relatório de vendas em CSV (BOM, ";", cabeçalho "Grupo;Vendas;Valor líquido (R$)", linha Total)',
  description: `Mesma consulta e mesmo acesso de /api/sales/reports/summary. ${reportDescription}`,
  querystring: reportQueryDoc,
  // F5-J1: o 200 é um arquivo (text/csv), não JSON; o mesmo corte da FIX-R1 F-07 em /api/pos/v2/reports/sales.csv.
  response: { 200: { description: 'Arquivo CSV (text/csv; charset=utf-8)', content: { 'text/csv': { schema: { type: 'string' } } } }, 400: E400, 401: E401, 403: E403Sales, 422: E422 },
} as const;

export const partySummaryRouteSchema = {
  tags: ['parties'], security,
  summary: 'Resumo do cliente: vendas, em aberto, vencido, orçamentos abertos e crédito',
  description: 'Exige ver a pessoa (senão 404, como a inexistente). salesCount, lastSaleAt, totalSoldCents e quotesOpen com sales.view ("só os seus": só os dele); '
    + 'openReceivablesCents (todas as origens) e overdueReceivablesCents (contas a receber vencidas, de todas as origens, no mesmo corte de dia útil do em aberto) com finance_receivables.view livre; '
    + 'lastCreditCheckAt com credit_checks.view. Pessoa anonimizada (LGPD): creditStatus e lastCreditCheckAt null e anonymized: true. Sem o acesso, a parte vem null e o nome dela em restricted (sales, receivables, credit_checks).',
  params: { type: 'object', properties: { id: { type: 'string' } } },
  response: { 200: ok('{ partyId, salesCount, lastSaleAt, totalSoldCents, openReceivablesCents, overdueReceivablesCents, quotesOpen, creditStatus, lastCreditCheckAt, anonymized, restricted }'), 400: E400, 401: E401, 403: E403Party, 404: E404 },
} as const;

const E403Receivables = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'ACCESS_SCOPE_DENIED', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil não vê clientes/fornecedores ou não vê TODAS as contas a receber (só os seus, ou limitado a conta/centro de custo)');

export const partyReceivablesRouteSchema = {
  tags: ['parties'], security,
  summary: 'Títulos a receber da pessoa (todas as origens), por vencimento, paginados',
  description: 'Exige finance_receivables.view livre (sem "só os seus" e sem limite de conta/centro de custo) ou ser o dono; senão 403 antes de ler a pessoa. '
    + 'Exige ver a pessoa (senão 404, como a inexistente). status: aberta | vencida | paga | cancelada | em_aberto (aberta + vencida); page (1+), pageSize (1 a 100, padrão 20). '
    + 'Cada título: id, description, amountCents, paidCents, openCents, dueDate (AAAA-MM-DD), status, origin, saleId, saleNumber, installment, installments.',
  params: { type: 'object', properties: { id: { type: 'string' } } },
  querystring: {
    type: 'object',
    properties: {
      companyId: { type: 'string' },
      status: { type: 'string', enum: [...LEDGER_PARTY_RECEIVABLE_FILTERS] },
      page: { type: 'integer', minimum: 1 },
      pageSize: { type: 'integer', minimum: 1, maximum: 100 },
    },
  },
  response: { 200: ok('{ items, total, page, pageSize }'), 400: E400, 401: E401, 403: E403Receivables, 404: E404 },
} as const;
