import { decideAccess } from '../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage, requireAnyAccess } from '../access-control/require-access.js';
import { successResponse } from '../core/responses.js';
import { moduleMemoryOf } from '../public-api/v1/module-memory.js';
import { shareScreenHandlers } from '../public-api/v1/screen-handlers.js';
import { METRIC_CATALOG, ReportCatalogError } from '../reports/catalog/index.js';
import {
  ReportEngineError, assertLibrary, buildReportScope, metricLookupOf, postgresCompanyTimeZone, postgresReportReadExecutor, reportSessionOf, runReport,
} from '../reports/engine/index.js';
import { reportDeniedMessage } from '../reports/library/denied-message.js';
import { REPORTS_LIBRARY } from '../reports/library/index.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { MetricDefinition } from '../../../shared/src/report-metric.types.js';
import type { AccessTarget } from '../access-control/access-policy.js';
import type { EffectiveAccess } from '../access-control/access.types.js';
import type { AnyLibraryReport, ReportReadExecutor, ReportScopeDependencies } from '../reports/engine/index.js';

/**
 * F6-B2 (REQ-F6-012, REQ-F6-024, REQ-F6-028, REQ-F6-029, REQ-F6-045): biblioteca de relatórios e catálogo de métricas.
 * Só leitura: nada é gravado, nenhuma trilha (ler relatório na tela não grava; exportar grava — D2).
 *
 *   GET /api/reports/library            lista os relatórios que a pessoa pode abrir e cujo módulo está ligado
 *   GET /api/reports/library/:key       executa (consulta: preset, from, to, comparison, granularity, page, pageSize + filtros)
 *   GET /api/reports/metrics            catálogo (relatórios: ver → tudo; senão só o que o perfil revela)
 *   GET /api/reports/metrics/:key       uma métrica (desconhecida ou não revelada → o mesmo 404)
 *
 * Ordem (ADR-0009 §2.6), no `preValidation`, ANTES de ler a consulta: sessão (401) → empresa ativa da sessão (`companyId`
 * de outra → 403 WORKSPACE_RECORD_COMPANY_DENIED) → RBAC de leitura → perfil. Executar: quem não abre NENHUM relatório da
 * biblioteca → 403 ACCESS_ACTION_DENIED; chave desconhecida, sem a ação na fonte (`report.access`) ou de módulo desligado →
 * o MESMO 404 REPORT_NOT_FOUND; com a ação na fonte mas restrita (`report.access` nega com ACCESS_OWN_ONLY ou
 * ACCESS_SCOPE_DENIED, ex.: DRE com títulos "só os seus") → 403 com esse código (REQ-F6-029). Depois: consulta (400 REPORT_PAGE_INVALID / REPORT_CURSOR_INVALID / REPORT_QUERY_INVALID, 422
 * REPORT_PERIOD_*) → UMA transação READ ONLY REPEATABLE READ com tempo-limite (503 REPORT_TIMEOUT), com o acesso de quem vê.
 * Junção: `app.ts` chama `registerReportsLibraryRoutes(app, reportsLibrary)` depois de `registerAccessControl`.
 */
export type ReportsLibraryPluginDependencies = {
  /** Relatórios da biblioteca. Padrão: `REPORTS_LIBRARY` (`reports/library/index.ts`, arquivo de junção). */
  reports?: readonly AnyLibraryReport[];
  /** Transação de leitura. Padrão: Postgres (`app.database`). */
  executor?: ReportReadExecutor;
  /** Relógio ("hoje" da empresa e "gerado em"). Padrão: o do sistema. */
  now?: () => Date;
  /** Fuso da empresa. Padrão: lido no Postgres (`companies.timezone`), antes da transação do relatório. */
  timeZoneOf?: ReportScopeDependencies['timeZoneOf'];
  /** Módulo ligado na empresa (e na licença). Padrão: `app.workspaceModuleAccess`. */
  moduleEnabled?: (scope: { tenantId: string; companyId: string }, moduleId: string, request: FastifyRequest) => Promise<boolean>;
  /** Tempo-limite de cada execução (padrão 15 s). */
  statementTimeoutMs?: number;
  /** Catálogo de métricas. Padrão: `METRIC_CATALOG` (arquivo de junção). */
  metricCatalog?: readonly MetricDefinition[];
};

/* ------------------------------------------------------------------------------------------------
 * OpenAPI (o esquema Fastify só descreve; quem valida é o motor, depois do acesso)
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
const E400 = errorEnvelope(400, ['REPORT_PAGE_INVALID', 'REPORT_CURSOR_INVALID', 'REPORT_QUERY_INVALID'], 'Página fora do limite (1 a 500 linhas), cursor alterado ou de outra empresa, relatório, período ou filtro, ou filtro fora do formato (campo desconhecido, comparação ou granularidade fora da lista)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'ACCESS_SCOPE_DENIED', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
  'O perfil não abre nenhum relatório da biblioteca (ou não vê nenhuma métrica), o acesso à fonte é restrito (só os seus ou escopo de centro/conta numa fonte da empresa inteira), ou a empresa pedida não é a da sessão');
/**
 * FIX-F6-W2: a LISTA não recusa o perfil sem relatório (devolve lista vazia); o 403 que ela devolve é o do RBAC
 * (AUTH_PERMISSION_DENIED) e o da empresa (WORKSPACE_RECORD_COMPANY_DENIED).
 * FIX-F6-W3: o enum leva também os códigos do perfil, porque a F2-H5 exige ACCESS_ACTION_DENIED no 403 de toda rota do
 * inventário pelo perfil (`openapi-access-responses-f2.test.ts`); sem eles o gerador trocava este 403 pelo padrão de lista
 * filtrada, que perdia os dois códigos reais e o `required` do envelope. A descrição diz que a lista não usa os ACCESS_*.
 */
const E403_LIST = errorEnvelope(403, ['AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'ACCESS_SCOPE_DENIED'],
  'Sem a permissão de leitura de dados da empresa (AUTH_PERMISSION_DENIED), ou a empresa pedida não é a da sessão (WORKSPACE_RECORD_COMPANY_DENIED). A lista não recusa pelo perfil: sem relatório que o perfil possa abrir, a resposta é 200 com a lista vazia; os códigos ACCESS_* são o contrato comum das rotas pelo perfil e não saem desta lista');
const E404 = errorEnvelope(404, ['REPORT_NOT_FOUND', 'REPORT_METRIC_NOT_FOUND'], 'Relatório ou métrica desconhecidos, sem acesso para o perfil ou de módulo desligado (a mesma resposta)');
const E422 = errorEnvelope(422, ['REPORT_PERIOD_INVALID', 'REPORT_PERIOD_TOO_LONG'], 'Período impossível (data que não existe, início depois do fim) ou longo demais (366 dias por dia ou semana; 24 meses por mês)');
const E503 = errorEnvelope(503, ['REPORT_TIMEOUT'], 'O relatório demorou demais: escolha um período menor ou menos filtros');
const security = [{ bearerAuth: [] }];
const tags = ['Relatórios'];
const keyParams = { type: 'object', properties: { key: { type: 'string' } } } as const;
const QUERY = 'Consulta: preset (hoje | ontem | ultimos_7_dias | ultimos_30_dias | mes_atual | mes_anterior | trimestre_atual | ano_atual | ano_anterior | personalizado; '
  + 'padrão mes_atual), from e to (AAAA-MM-DD, só no personalizado; data de negócio no fuso da empresa), comparison (nenhuma | periodo_anterior | ano_anterior), '
  + 'granularity (dia | semana | mes; padrão dia — até 366 dias; mês até 24 meses), page (desde 1), pageSize (1–500; padrão 50), cursor (opcional; o page.nextCursor da página anterior) e os filtros do relatório. '
  + 'Listas de detalhe (movimentacoes_estoque, contas_do_periodo, oportunidades, vendas_do_caixa, tarefas, catalogo_itens, atendimentos) trazem page.nextCursor: '
  + 'com ele a página começa depois da última linha vista e page é só o número mostrado; null = acabou. '
  + 'Para continuar, envie em cursor o page.nextCursor recebido e mantenha o período e os filtros; page e pageSize podem mudar. '
  + 'Avançando assim nenhuma linha se repete, mas linha criada ou alterada depois de a lista ser aberta pode não aparecer até voltar à primeira página. '
  + 'Os demais relatórios paginam por page e recusam cursor.';

const schemas = {
  list: {
    tags, security, summary: 'Biblioteca de relatórios',
    description: 'Os relatórios que a pessoa pode abrir (o acesso da fonte de cada um) e cujo módulo está ligado na empresa; perfil sem nenhum → lista vazia. Itens: { key, title, module }.',
    response: { 200: ok('Relatórios disponíveis'), 401: E401, 403: E403_LIST },
  },
  run: {
    tags, security, params: keyParams, summary: 'Executa um relatório da biblioteca',
    description: `${QUERY} Devolve { report: ReportResult } — período, comparação (totalsComparison com deltaCents e percentBp; base 0 → null), colunas tipadas, `
      + 'linhas da página, totais em centavos inteiros, bloco de conferência (reportCents × sourceCents, differenceCents; unit = centavos | quantidade | pontos_base, ausente = centavos), métricas do catálogo e a base usada de cada uma '
      + '(metricBases), partial/restricted pelo acesso de quem vê, limitações, generatedAt, dataAsOf (instante do retrato) e timeZone. Roda numa transação só de '
      + 'leitura (REPEATABLE READ) com tempo-limite, com o acesso de quem vê.',
    response: { 200: ok('Relatório'), 400: E400, 401: E401, 403: E403, 404: E404, 422: E422, 503: E503 },
  },
  metrics: {
    tags, security, summary: 'Catálogo de métricas dos relatórios',
    description: 'Cada métrica com chave, rótulo, unidade, base de período (e as bases permitidas), origem (tabelas e colunas), fórmula, atualização, limitações, '
      + 'quem a revela e o selo de estimativa. Relatórios: ver → todas; sem ele, só as reveladas pelo perfil. Itens: { items: MetricDefinition[] }.',
    response: { 200: ok('Métricas'), 401: E401, 403: E403 },
  },
  metric: {
    tags, security, params: keyParams, summary: 'Uma métrica do catálogo ("Sobre esta métrica")',
    description: 'Devolve { metric: MetricDefinition }. Desconhecida ou não revelada ao perfil → o mesmo 404 REPORT_METRIC_NOT_FOUND.',
    response: { 200: ok('Métrica'), 401: E401, 403: E403, 404: E404 },
  },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

async function accessOf(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server?.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

const actorOf = (request: FastifyRequest): string => request.actor?.id ?? '';
const keyOf = (request: FastifyRequest): string => {
  const key = (request.params as { key?: unknown } | undefined)?.key;
  return typeof key === 'string' ? key : '';
};

const VIEW_REPORTS: AccessTarget = { resource: 'reports', action: 'view' };
const notFound = (): ReportEngineError => new ReportEngineError('REPORT_NOT_FOUND');
const metricNotFound = (): ReportCatalogError => new ReportCatalogError('REPORT_METRIC_NOT_FOUND');

/** A métrica é revelada ao perfil: relatórios: ver, ou alguma das fontes que a revelam. */
function metricVisible(actorId: string, access: EffectiveAccess, metric: MetricDefinition): boolean {
  if (decideAccess(actorId, access, VIEW_REPORTS).allowed) return true;
  return metric.revealedBy.some((target) => decideAccess(actorId, access, { resource: target.resource as AccessTarget['resource'], action: 'view' }).allowed);
}

export async function registerReportsLibraryRoutes(app: FastifyInstance, dependencies: ReportsLibraryPluginDependencies = {}): Promise<void> {
  const reports = [...(dependencies.reports ?? REPORTS_LIBRARY)];
  assertLibrary(reports);
  const catalog = [...(dependencies.metricCatalog ?? METRIC_CATALOG)];
  const metricLookup = metricLookupOf(catalog);
  const now = dependencies.now ?? (() => new Date());
  const executor = dependencies.executor ?? postgresReportReadExecutor(app.database);
  const timeZoneOf = dependencies.timeZoneOf ?? postgresCompanyTimeZone(app.database);
  const moduleEnabled = dependencies.moduleEnabled ?? (async (scope: { tenantId: string; companyId: string }, moduleId: string, request: FastifyRequest) => {
    // R-F7-44: só a API v1 usa a memória de 15 s de módulo e plano.
    const modules = request.delegated ? moduleMemoryOf(app) : app.workspaceModuleAccess;
    try {
      await modules.assertEnabled(scope, moduleId, { requireExternalReadiness: false });
      return true;
    } catch (error) {
      // Módulo desligado, fora da licença ou do plano (4xx): o relatório some. Falha do banco (5xx) sobe.
      const status = (error as { statusCode?: unknown })?.statusCode;
      if (typeof status === 'number' && status >= 400 && status < 500) return false;
      throw error;
    }
  });
  /** Alvos que revelam alguma métrica do catálogo (portão do catálogo: relatórios: ver OU um deles). */
  const metricTargets: AccessTarget[] = [VIEW_REPORTS, ...new Map(catalog.flatMap((metric) => metric.revealedBy)
    .map((target) => [target.resource, { resource: target.resource as AccessTarget['resource'], action: 'view' as const }])).values()];

  /** O que cada requisição já decidiu no `preValidation` (o relatório escolhido e o acesso lido ali). */
  const decided = new WeakMap<FastifyRequest, { report: AnyLibraryReport; access: EffectiveAccess }>();

  const openable = async (request: FastifyRequest, scope: { tenantId: string; companyId: string }, access: EffectiveAccess): Promise<AnyLibraryReport[]> => {
    const allowed = reports.filter((report) => report.access(actorOf(request), access).allowed);
    const enabled: AnyLibraryReport[] = [];
    const modules = new Map<string, boolean>();
    for (const report of allowed) {
      if (!modules.has(report.module)) modules.set(report.module, await moduleEnabled(scope, report.module, request));
      if (modules.get(report.module) === true) enabled.push(report);
    }
    return enabled;
  };

  const accessFirst = {
    list: async (request: FastifyRequest) => {
      reportSessionOf(request);
    },
    run: async (request: FastifyRequest) => {
      const session = reportSessionOf(request);
      const access = await accessOf(request);
      const allowed = reports.filter((report) => report.access(session.actorId, access).allowed);
      if (allowed.length === 0) throw new AccessDeniedError('ACCESS_ACTION_DENIED', accessDeniedMessage('ACCESS_ACTION_DENIED', VIEW_REPORTS));
      const report = reports.find((candidate) => candidate.key === keyOf(request));
      if (!report) throw notFound();
      const decision = report.access(session.actorId, access);
      if (!decision.allowed) {
        // Sem a ação na fonte: o mesmo 404 do inexistente. Com a ação, mas restrita ("só os seus" ou escopo de centro/conta
        // numa fonte que soma a empresa inteira, ex.: DRE): 403 com o código da fonte (REQ-F6-029; ADR-0009 §2.6).
        if (decision.code === 'ACCESS_ACTION_DENIED') throw notFound();
        throw new AccessDeniedError(decision.code, reportDeniedMessage(report.key, decision.code));
      }
      if (!(await moduleEnabled(session.scope, report.module, request))) throw notFound();
      decided.set(request, { report, access });
    },
    metrics: async (request: FastifyRequest) => {
      reportSessionOf(request);
      await requireAnyAccess(request, metricTargets);
    },
  };

  const list = async (request: FastifyRequest) => {
    const session = reportSessionOf(request);
    const items = (await openable(request, session.scope, await accessOf(request))).map((report) => ({ key: report.key, title: report.title, module: report.module }));
    return successResponse({ items }, request.id);
  };
  const run = async (request: FastifyRequest) => {
    const chosen = decided.get(request);
    if (!chosen) throw notFound();
    const scope = await buildReportScope(request, { now, timeZoneOf, accessOf: async () => chosen.access });
    const report = await runReport(chosen.report, scope, request.query, {
      executor, now, metricLookup, ...(dependencies.statementTimeoutMs === undefined ? {} : { statementTimeoutMs: dependencies.statementTimeoutMs }),
    });
    return successResponse({ report }, request.id);
  };
  app.get('/api/reports/library', { schema: schemas.list, preValidation: accessFirst.list }, list);
  app.get('/api/reports/library/:key', { schema: schemas.run, preValidation: accessFirst.run }, run);
  shareScreenHandlers(app, { reports: { guard: accessFirst.run, list, run, metricUnit: (key) => catalog.find((metric) => metric.key === key)?.unit } });

  app.get('/api/reports/metrics', { schema: schemas.metrics, preValidation: accessFirst.metrics }, async (request) => {
    const session = reportSessionOf(request);
    const access = await accessOf(request);
    return successResponse({ items: catalog.filter((metric) => metricVisible(session.actorId, access, metric)) }, request.id);
  });

  app.get('/api/reports/metrics/:key', { schema: schemas.metric, preValidation: accessFirst.metrics }, async (request) => {
    const session = reportSessionOf(request);
    const access = await accessOf(request);
    const metric = catalog.find((candidate) => candidate.key === keyOf(request));
    if (!metric || !metricVisible(session.actorId, access, metric)) throw metricNotFound();
    return successResponse({ metric }, request.id);
  });
}
