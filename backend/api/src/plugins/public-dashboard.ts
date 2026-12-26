import { z } from 'zod';

import { createLlmProvider } from '../ai/sofia/enterprise/sofia-enterprise.factory.js';
import { successResponse } from '../core/responses.js';
import { createInsightLimit } from '../dashboard/dashboard-insight-limit.js';
import { DashboardInsightService, DashboardService } from '../dashboard/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/index.js';
import { filterByAccess, workspaceListAccess } from '../access-control/require-access.js';
import { projectModuleStates } from '../workspace-records/module-state-projection.js';
import { dashboardResources, isDashboardCommercialResource, isDashboardLedgerResource } from '../dashboard/dashboard.types.js';
import { createDashboardCommercialSource, dashboardCommercialReach, postgresDashboardCommercialReaders } from '../dashboard/dashboard-commercial.source.js';
import { createDashboardFinanceSource, dashboardFinanceLoader, dashboardFinanceVisibility, hasDashboardFinanceAccess } from '../dashboard/dashboard-finance.source.js';
import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import { financeReadBackendOf } from '../finance/finance-read-backend.js';

import { RedisRateWindowStore } from '../public-api/v1/rate-limit.js';
import { effectiveMembershipRole } from '../membership/context/effective-role.js';
import { membershipRoleToActorRole } from '../security/rbac/membership-actor-role.js';
import { documentQuery } from './openapi-request-body.js';
import type { ConfigService } from '../config/config.service.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { MembershipContext, MembershipRole } from '../membership/index.js';
import type { DashboardAccess, DashboardResource } from '../dashboard/index.js';
import type { DashboardCommercialReaders } from '../dashboard/dashboard-commercial.source.js';
import type { DashboardFinanceSource } from '../dashboard/dashboard-finance.source.js';
import type { FinanceReadBackend } from '../finance/finance-read-backend.js';
import type { EffectiveAccess } from '../access-control/access.types.js';
import type { ActorRole } from '../security/index.js';

const insightQuerySchema = z.object({
  companyId: z.string().trim().min(1).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  timezone: z.string().trim().min(1).max(80).default('UTC'),
}).strict();

const querySchema = z.object({
  companyId: z.string().trim().min(1).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  timezone: z.string().trim().min(1).max(80).default('UTC'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
}).strict();

export type DashboardPluginDependencies = {
  /**
   * F2-I2: leitores do domínio comercial novo (pessoas, funil, vendas). O que faltar: Postgres
   * (`app.database`, RLS por empresa). App de teste: os repositórios em memória das pessoas, do funil e
   * das vendas (junção em `app.ts`).
   */
  commercial?: Partial<DashboardCommercialReaders>;
  /**
   * F3-C4: razão do financeiro do Início. O que faltar: o decorado em `app.financeReads` (app de teste:
   * o MESMO razão em memória dos títulos) ou o Postgres (`app.database`).
   */
  finance?: FinanceReadBackend<unknown>;
  /**
   * JUNÇÃO O15 (O15D): o fuso de negócio da empresa para o "hoje" das tarefas. O que faltar: `companies.timezone` no Postgres
   * (`app.database`, RLS da empresa); app sem banco: `America/Sao_Paulo`.
   */
  businessTimeZone?: (scope: { tenantId: string; companyId: string }) => Promise<string>;
};

export async function registerPublicDashboardRoutes(app: FastifyInstance, config: ConfigService, dependencies: DashboardPluginDependencies = {}): Promise<void> {
  const onDatasetError = (event: Record<string, unknown>) => {
    app.log.warn({ event: 'dashboard.dataset_unavailable', ...event }, 'Dashboard dataset could not be loaded');
  };
  // F2-I2: clientes, funil e vendas vêm do domínio novo; os leitores são resolvidos na primeira leitura
  // (o banco e os repositórios já estão no ar quando a rota roda).
  let commercialReaders: DashboardCommercialReaders | undefined;
  const commercial = () => {
    commercialReaders ??= { ...postgresDashboardCommercialReaders(app.database), ...dependencies.commercial };
    return createDashboardCommercialSource(commercialReaders);
  };
  // F1-C3 (risco 2): o Início só soma e conta o que o perfil de acesso enxerga. Cada requisição
  // lê os registros já filtrados (ownOnly, conta bancária, centro de custo) e o conjunto de
  // datasets vem do perfil (sem view → PERMISSION_DENIED, nunca zero falso).
  // F1-FIX12 item 8: o card de módulos usa a mesma projeção de `GET /api/modules` (F1-FIX11): quem
  // não vê configurações recebe só o estado de cada módulo, nunca PERMISSION_DENIED.
  // F3-C4: o financeiro vem do razão (resolvido na primeira leitura, como os comerciais).
  let financeSource: DashboardFinanceSource | undefined;
  const finance = () => {
    financeSource ??= createDashboardFinanceSource({ backend: dependencies.finance ?? financeReadBackendOf(app) });
    return financeSource;
  };
  const businessTimeZone = dependencies.businessTimeZone ?? (app.hasDecorator('database')
    ? (scope: { tenantId: string; companyId: string }) => app.database.withTenantScope(scope, (transaction) => readCompanyTimeZone(transaction, scope))
    : undefined);
  const dashboardFor = (request: FastifyRequest) => new DashboardService({
    listAll: async ({ resource, tenantId, companyId, from, to, timezone }) => {
      if (isDashboardLedgerResource(resource)) throw new Error('DASHBOARD_LEDGER_DATASET_NOT_A_RECORD_LIST');
      if (isDashboardCommercialResource(resource)) {
        // F2-I2: mesmo alcance das telas (clientes / vendas): "só os seus" filtra no repositório.
        const reach = dashboardCommercialReach(actorIdOf(request), await effectiveAccess(request), resource);
        if (reach.mode === 'denied') throw Object.assign(new Error('Sem acesso ao dataset.'), { code: 'PERMISSION_DENIED' });
        return commercial().load({ tenantId, companyId, resource, reach, from, to, timezone });
      }
      const records = await app.workspaceRecords.listAll({ tenantId, companyId, resource });
      if (resource === 'modules' && (await workspaceListAccess(request, 'modules')).mode === 'denied') return projectModuleStates(records);
      return filterByAccess(request, resource, records);
    },
  }, () => new Date(), onDatasetError,
  // F3-C4: mesma visibilidade da API de títulos (B5): direção, "só os seus", escopo de centro e de conta.
  dashboardFinanceLoader(finance(), async () => dashboardFinanceVisibility(actorIdOf(request), await effectiveAccess(request))),
  // JUNÇÃO O15 (O15D): o "hoje" das tarefas é o da empresa (`companies.timezone` com a RLS dela); app sem banco: o padrão.
  businessTimeZone);
  app.get('/api/dashboard/summary', {
    config: { rateLimit: { max: Math.min(config.get('RATE_LIMIT_MAX'), 120), timeWindow: config.get('RATE_LIMIT_WINDOW') } },
    schema: { ...dashboardOpenApi, ...documentQuery(querySchema) },
  }, async (request) => {
    requireAuthentication(request);
    const query = querySchema.parse(request.query);
    const scope = resolveWorkspaceRecordScope(request.membershipContext, query.companyId);
    requirePermission(request, 'workspace:data:read', { ...scope, scope: 'company' });
    assertTimezone(query.timezone);
    const to = query.to ? new Date(query.to) : new Date();
    const from = query.from ? new Date(query.from) : new Date(to.getTime() - 180 * 86_400_000);
    if (from > to || to.getTime() - from.getTime() > 366 * 86_400_000) {
      throw Object.assign(new Error('Período inválido. Use no máximo 366 dias.'), { statusCode: 400, code: 'DASHBOARD_PERIOD_INVALID' });
    }
    return successResponse(await dashboardFor(request).summary(
      { ...scope, from, to, timezone: query.timezone, page: query.page, pageSize: query.pageSize, requestId: request.id },
      await dashboardAccessForProfile(request),
    ), request.id);
  });

  const insights = new DashboardInsightService(
    createLlmProvider(app),
    undefined,
    undefined,
    // A rejected attempt costs the owner about five seconds of blank card. It
    // used to leave no trace at all, so the only symptom in production was a
    // slow panel with no explanation anywhere.
    ({ attempt, reason }) => app.log.warn({ attempt, reason }, 'dashboard insight attempt rejected'),
    undefined,
    createInsightLimit(new RedisRateWindowStore(app.redis), { onUnavailable: () => app.log.warn({ event: 'dashboard_insight_limit_unavailable' }, 'Redis fora: a análise do painel está pausada até ele voltar') }),
  );
  app.get('/api/dashboard/insight', {
    config: { rateLimit: { max: Math.min(config.get('RATE_LIMIT_MAX'), 20), timeWindow: config.get('RATE_LIMIT_WINDOW') } },
    schema: { ...dashboardInsightOpenApi, ...documentQuery(insightQuerySchema) },
  }, async (request) => {
    requireAuthentication(request);
    const query = insightQuerySchema.parse(request.query);
    const scope = resolveWorkspaceRecordScope(request.membershipContext, query.companyId);
    requirePermission(request, 'workspace:data:read', { ...scope, scope: 'company' });
    assertTimezone(query.timezone);
    const to = query.to ? new Date(query.to) : new Date();
    const from = query.from ? new Date(query.from) : new Date(to.getTime() - 180 * 86_400_000);
    if (from > to || to.getTime() - from.getTime() > 366 * 86_400_000) {
      throw Object.assign(new Error('Período inválido. Use no máximo 366 dias.'), { statusCode: 400, code: 'DASHBOARD_PERIOD_INVALID' });
    }
    // The insight only rephrases what this actor was already allowed to read.
    const summary = await dashboardFor(request).summary(
      { ...scope, from, to, timezone: query.timezone, page: 1, pageSize: 25, requestId: request.id },
      await dashboardAccessForProfile(request),
    );
    const insight = await insights.generate(summary, { tenantId: scope.tenantId, companyId: scope.companyId });
    if (insight.status === 'unavailable') {
      app.log.info({ event: 'dashboard.insight_unavailable', reasonCode: insight.reasonCode, tenantId: scope.tenantId }, 'Sofia dashboard insight was not produced');
    }
    return successResponse(insight, request.id);
  });
}

/** F1-C3: datasets que o perfil de acesso da empresa deixa ver (o mesmo critério das listas). */
export async function dashboardAccessForProfile(request: FastifyRequest): Promise<DashboardAccess> {
  const access = await effectiveAccess(request);
  const actorId = actorIdOf(request);
  // F1-FIX12 item 8: o estado dos módulos é de todo membro ativo (projeção no `listAll` acima).
  const visible = await Promise.all(dashboardResources.map(async (resource) => {
    if (isDashboardCommercialResource(resource)) return dashboardCommercialReach(actorId, access, resource).mode === 'denied' ? undefined : resource;
    // F3-C4: financeiro = vê contas a receber OU a pagar (a regra da API de títulos).
    if (isDashboardLedgerResource(resource)) return hasDashboardFinanceAccess(dashboardFinanceVisibility(actorId, access)) ? resource : undefined;
    return resource !== 'modules' && (await workspaceListAccess(request, resource)).mode === 'denied' ? undefined : resource;
  }));
  return new Set(visible.filter((resource): resource is DashboardResource => resource !== undefined));
}

function actorIdOf(request: FastifyRequest): string {
  return request.actor?.id ?? '';
}

async function effectiveAccess(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

const allDashboardResources = new Set<DashboardResource>(dashboardResources);
const dashboardResourcesByRole: Partial<Record<MembershipRole, readonly DashboardResource[]>> = {
  manager: [...dashboardResources],
  operator: ['customers', 'opportunities', 'sales', 'tasks', 'automations', 'whatsapp', 'modules'],
  accountant: ['finance', 'tasks', 'automations'],
  lawyer: ['customers', 'tasks'],
  viewer: ['tasks'],
};

export function dashboardAccessForMembership(membership: MembershipContext | undefined, actorRole?: ActorRole): DashboardAccess {
  if (!membership) return new Set();
  const membershipRole = effectiveMembershipRole(membership.tenantRole, membership.companyRole);
  // F1-FIX3: mapa único; papel de vínculo desconhecido não vê nada no painel.
  const effectiveActorRole = actorRole ?? membershipRoleToActorRole(membershipRole);
  if (!effectiveActorRole) return new Set();
  if (['platform_owner', 'system', 'tenant_owner', 'tenant_admin', 'manager'].includes(effectiveActorRole)) {
    return new Set(allDashboardResources);
  }
  if (effectiveActorRole === 'viewer') return new Set(dashboardResourcesByRole.viewer);
  if (membershipRole === 'accountant' || membershipRole === 'lawyer') {
    return new Set(dashboardResourcesByRole[membershipRole]);
  }
  return new Set(dashboardResourcesByRole.operator);
}


function assertTimezone(timezone: string): void {
  try {
    new Intl.DateTimeFormat('pt-BR', { timeZone: timezone }).format();
  } catch {
    throw Object.assign(new Error('Fuso horário IANA inválido.'), { statusCode: 400, code: 'DASHBOARD_TIMEZONE_INVALID' });
  }
}

const errorResponse = { type: 'object', additionalProperties: true };
const resourceSchema = { type: 'string', enum: [...dashboardResources] };
const metricSchema = { type: 'object', required: ['key', 'value', 'previousValue', 'changePercent', 'trend', 'unit', 'status', 'source', 'sourceUpdatedAt'], properties: { key: { type: 'string', enum: ['contacts_created', 'open_deals', 'revenue_received', 'receivables_open', 'tasks_open', 'automations_configured'] }, value: { type: ['number', 'null'] }, previousValue: { type: ['number', 'null'] }, changePercent: { type: ['number', 'null'] }, trend: { type: 'string', enum: ['up', 'down', 'flat'] }, unit: { type: 'string', enum: ['count', 'BRL'] }, status: { type: 'string', enum: ['available', 'unavailable'] }, source: resourceSchema, sourceUpdatedAt: { type: ['string', 'null'], format: 'date-time' } }, additionalProperties: false };
/** Esquema do item de atenção do Início (exportado para o teste conferir as descrições sem depender do JSON regenerado). */
export const attentionSchema = { type: 'object', required: ['id', 'kind', 'severity', 'title', 'description', 'dueAt', 'responsible', 'impact', 'impactAmount', 'actionLabel', 'actionHref', 'source', 'sourceId'], properties: { id: { type: 'string' }, kind: { type: 'string', enum: ['overdue_task', 'overdue_receivable', 'failed_automation'] }, severity: { type: 'string', enum: ['critical', 'high', 'medium'] }, title: { type: 'string' }, description: { type: 'string' }, dueAt: { type: ['string', 'null'], format: 'date-time', description: 'Instante do prazo. Em prazo de data pura (dueDate preenchido) é o início do dia no fuso da empresa: para o dia, use dueDate, nunca o corte de dueAt (em fuso a leste de UTC daria o dia anterior). Em prazo com horário é o próprio instante; null em automação.' }, dueDate: { type: ['string', 'null'], pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'dueDate é o dia do prazo de data pura (AAAA-MM-DD), sem hora e sem fuso; dueAt é o início do dia dessa data no fuso da empresa. null em prazo com horário e em automação.' }, responsible: { type: ['string', 'null'] }, impact: { type: 'string' }, impactAmount: { type: ['number', 'null'] }, actionLabel: { type: 'string' }, actionHref: { type: 'string' }, source: { type: 'string', enum: ['tasks', 'finance', 'automations'] }, sourceId: { type: 'string' } }, additionalProperties: false };
const availabilitySchema = { type: 'string', enum: ['available', 'unavailable'] };
// `basis` diz se a etapa conta o movimento do período ou o que está parado nela
// agora. O serviço sempre calculou o campo, mas o esquema não o declarava e,
// com additionalProperties: false, o Fastify o removia da resposta — o painel
// então exibia etapas de fluxo e de estoque lado a lado sem dizer qual era qual.
const journeyStageSchema = { type: 'object', required: ['key', 'count', 'value', 'conversionFromPrevious', 'basis', 'status', 'source', 'href'], properties: { key: { type: 'string', enum: ['contacts', 'conversations', 'opportunities', 'proposals', 'sales', 'receipts'] }, count: { type: ['number', 'null'] }, value: { type: ['number', 'null'] }, conversionFromPrevious: { type: ['number', 'null'] }, basis: { type: 'string', enum: ['period', 'current'] }, status: availabilitySchema, source: resourceSchema, href: { type: 'string' } }, additionalProperties: false };
const financeOverviewSchema = { type: 'object', required: ['status', 'notice', 'received', 'receivableForecast', 'receivableOverdue', 'payablesOpen', 'expensesPaid', 'netCashFlow', 'projectedNetFlow'], properties: { status: availabilitySchema, notice: { type: ['string', 'null'], description: 'Por que há valor null com o bloco disponível: o lado do financeiro que o perfil não vê' }, received: { type: ['number', 'null'] }, receivableForecast: { type: ['number', 'null'] }, receivableOverdue: { type: ['number', 'null'] }, payablesOpen: { type: ['number', 'null'] }, expensesPaid: { type: ['number', 'null'] }, netCashFlow: { type: ['number', 'null'] }, projectedNetFlow: { type: ['number', 'null'] } }, additionalProperties: false };
const servicePrioritySchema = { type: 'object', required: ['id', 'customer', 'channel', 'priority', 'assignee', 'slaDueAt', 'reason'], properties: { id: { type: 'string' }, customer: { type: 'string' }, channel: { type: 'string' }, priority: { type: 'string' }, assignee: { type: ['string', 'null'] }, slaDueAt: { type: ['string', 'null'], format: 'date-time' }, reason: { type: 'string', enum: ['sla_breached', 'awaiting_team', 'unassigned'] } }, additionalProperties: false };
const serviceOverviewSchema = { type: 'object', required: ['status', 'awaitingTeamResponse', 'inProgress', 'unassigned', 'aboveSla', 'firstResponseAverageMinutes', 'volumeByChannel', 'priorities'], properties: { status: availabilitySchema, awaitingTeamResponse: { type: ['number', 'null'] }, inProgress: { type: ['number', 'null'] }, unassigned: { type: ['number', 'null'] }, aboveSla: { type: ['number', 'null'] }, firstResponseAverageMinutes: { type: ['number', 'null'] }, volumeByChannel: { type: 'array', items: { type: 'object', required: ['channel', 'count'], properties: { channel: { type: 'string' }, count: { type: 'number' } }, additionalProperties: false } }, priorities: { type: 'array', items: servicePrioritySchema } }, additionalProperties: false };
const operationOverviewSchema = { type: 'object', required: ['tasks', 'enabledOptionalModules'], properties: { tasks: { type: 'object', required: ['status', 'dueToday', 'overdue', 'open'], properties: { status: availabilitySchema, dueToday: { type: ['number', 'null'] }, overdue: { type: ['number', 'null'] }, open: { type: ['number', 'null'] } }, additionalProperties: false }, enabledOptionalModules: { type: 'array', items: { type: 'string' } } }, additionalProperties: false };
const dashboardOpenApi = {
  tags: ['Dashboard'], summary: 'Retorna o resumo operacional agregado da empresa', security: [{ bearerAuth: [] }],
  querystring: { type: 'object', properties: { companyId: { type: 'string', minLength: 1 }, from: { type: 'string', format: 'date-time' }, to: { type: 'string', format: 'date-time' }, timezone: { type: 'string', default: 'UTC', maxLength: 80 }, page: { type: 'integer', minimum: 1, default: 1 }, pageSize: { type: 'integer', minimum: 1, maximum: 100, default: 25 } }, additionalProperties: false },
  response: { 200: { type: 'object', required: ['success', 'data', 'error', 'meta', 'requestId', 'timestamp'], properties: { success: { const: true }, data: { type: 'object', required: ['contractVersion', 'availability', 'period', 'definitions', 'datasets', 'metrics', 'revenue', 'attention', 'commercialJourney', 'financeOverview', 'serviceOverview', 'operationOverview', 'recentActivity', 'generatedAt'], properties: { contractVersion: { type: 'string', const: '2026-08-15' }, availability: { type: 'string', enum: ['available', 'partial', 'unavailable'] }, period: { type: 'object', required: ['from', 'to', 'timezone'], properties: { from: { type: 'string', format: 'date-time' }, to: { type: 'string', format: 'date-time' }, timezone: { type: 'string' } }, additionalProperties: false }, definitions: { type: 'object', additionalProperties: { type: 'string' } }, datasets: { type: 'array', items: { type: 'object', required: ['resource', 'status', 'recordCount'], properties: { resource: resourceSchema, status: availabilitySchema, recordCount: { type: 'integer', minimum: 0 }, reasonCode: { type: 'string', enum: ['DASHBOARD_DATASET_UNAVAILABLE', 'PERMISSION_DENIED'] } }, additionalProperties: false, description: 'Unavailable datasets use PERMISSION_DENIED when the actor lacks the dataset capability; their records are never loaded.' } }, metrics: { type: 'array', items: metricSchema }, revenue: { type: 'array', items: { type: 'object', required: ['period', 'revenue', 'expenses'], properties: { period: { type: 'string', pattern: '^\\d{4}-\\d{2}$' }, revenue: { type: ['number', 'null'], description: 'null = o perfil não vê as contas a receber' }, expenses: { type: ['number', 'null'], description: 'null = o perfil não vê as contas a pagar' } }, additionalProperties: false } }, attention: { type: 'object', required: ['items', 'total'], properties: { items: { type: 'array', items: attentionSchema }, total: { type: 'integer', minimum: 0 } }, additionalProperties: false }, commercialJourney: { type: 'array', items: journeyStageSchema }, financeOverview: financeOverviewSchema, serviceOverview: serviceOverviewSchema, operationOverview: operationOverviewSchema, recentActivity: { type: 'object', required: ['items', 'total', 'page', 'pageSize', 'hasNextPage'], properties: { items: { type: 'array', items: { type: 'object', required: ['id', 'resource', 'title', 'occurredAt'], properties: { id: { type: 'string' }, resource: resourceSchema, title: { type: 'string' }, status: { type: 'string' }, occurredAt: { type: 'string', format: 'date-time' } }, additionalProperties: false } }, total: { type: 'integer', minimum: 0 }, page: { type: 'integer', minimum: 1 }, pageSize: { type: 'integer', minimum: 1 }, hasNextPage: { type: 'boolean' } }, additionalProperties: false }, generatedAt: { type: 'string', format: 'date-time' } }, additionalProperties: false }, error: { type: 'null' }, meta: { type: 'object' }, requestId: { type: 'string' }, timestamp: { type: 'string', format: 'date-time' } }, additionalProperties: false }, 400: errorResponse, 401: errorResponse, 403: errorResponse },
};
const insightActionSchema = { type: 'object', required: ['label', 'href'], properties: { label: { type: 'string' }, href: { type: 'string' } }, additionalProperties: false };
const dashboardInsightOpenApi = {
  tags: ['Dashboard'],
  summary: 'Retorna o resumo executivo da Sofia sobre o painel, ancorado apenas em dados autorizados',
  security: [{ bearerAuth: [] }],
  querystring: { type: 'object', properties: { companyId: { type: 'string', minLength: 1 }, from: { type: 'string', format: 'date-time' }, to: { type: 'string', format: 'date-time' }, timezone: { type: 'string', default: 'UTC', maxLength: 80 } }, additionalProperties: false },
  response: {
    200: {
      type: 'object',
      required: ['success', 'data', 'error', 'meta', 'requestId', 'timestamp'],
      properties: {
        success: { const: true },
        data: {
          type: 'object',
          required: ['contractVersion', 'status', 'headline', 'highlights', 'risks', 'suggestedActions', 'basedOn', 'provider', 'model', 'generatedAt'],
          properties: {
            contractVersion: { type: 'string', const: '2026-08-22' },
            status: { type: 'string', enum: ['available', 'unavailable'] },
            reasonCode: { type: 'string', enum: ['SOFIA_LLM_UNAVAILABLE', 'SOFIA_OUTPUT_INVALID', 'SOFIA_OUTPUT_UNGROUNDED', 'DASHBOARD_DATA_UNAVAILABLE'], description: 'Presente somente quando status é unavailable. Nenhum texto é inventado para preencher a lacuna.' },
            headline: { type: ['string', 'null'] },
            highlights: { type: 'array', items: { type: 'string' } },
            risks: { type: 'array', items: { type: 'string' } },
            suggestedActions: { type: 'array', items: insightActionSchema },
            basedOn: {
              type: 'object',
              required: ['metrics', 'unavailableDatasets', 'period', 'summaryGeneratedAt'],
              properties: {
                metrics: { type: 'array', items: { type: 'string', enum: ['contacts_created', 'open_deals', 'revenue_received', 'receivables_open', 'tasks_open', 'automations_configured'] } },
                unavailableDatasets: { type: 'array', items: resourceSchema },
                period: { type: 'object', required: ['from', 'to', 'timezone'], properties: { from: { type: 'string', format: 'date-time' }, to: { type: 'string', format: 'date-time' }, timezone: { type: 'string' } }, additionalProperties: false },
                summaryGeneratedAt: { type: 'string', format: 'date-time' },
              },
              additionalProperties: false,
            },
            provider: { type: ['string', 'null'] },
            model: { type: ['string', 'null'] },
            generatedAt: { type: 'string', format: 'date-time' },
          },
          additionalProperties: false,
        },
        error: { type: 'null' },
        meta: { type: 'object' },
        requestId: { type: 'string' },
        timestamp: { type: 'string', format: 'date-time' },
      },
      additionalProperties: false,
    },
    400: errorResponse,
    401: errorResponse,
    403: errorResponse,
    429: { ...errorResponse, description: 'Limite de análises por hora (da empresa ou da conexão). Retry-After diz quando tentar de novo.' },
  },
};
