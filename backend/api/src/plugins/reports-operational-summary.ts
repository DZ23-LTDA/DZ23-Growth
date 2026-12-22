import { assertPeriodLimit, PERIOD_PRESETS, resolvePeriod } from '../../../shared/src/report-period.js';
import { requireAnyAccess } from '../access-control/require-access.js';
import { successResponse } from '../core/responses.js';
import {
  DEFAULT_STATEMENT_TIMEOUT_MS, ReportEngineError, buildReportScope, postgresCompanyTimeZone, postgresReportReadExecutor, reportRunContextOf, reportSessionOf,
} from '../reports/engine/index.js';
import { postgresOperationalSummaryReader } from '../reports/indicators/operational-summary.reader.js';
import { OPERATIONAL_BLOCKS, OPERATIONAL_BLOCK_SOURCES, OPERATIONAL_SOURCE_TARGETS, summarizeOperational } from '../reports/indicators/operational-summary.service.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Period, PeriodPreset } from '../../../shared/src/report-period.js';
import type { ReportReadExecutor, ReportScopeDependencies } from '../reports/engine/index.js';
import type { OperationalSummaryReader } from '../reports/indicators/operational-summary.reader.js';
import type { OperationalBlockKey } from '../reports/indicators/operational-summary.service.js';

/**
 * F6-I1 (REQ-F6-009, REQ-F6-038, REQ-F6-041): resumo operacional dos Relatórios calculado no SERVIDOR.
 *
 *   GET /api/reports/indicators/operational-summary?preset|from|to
 *
 * Só leitura: nada é gravado, nenhuma trilha (ler na tela não grava). Ordem (ADR-0009 §2.6), no `preValidation`, ANTES de
 * ler a consulta: sessão (401) → empresa ativa da sessão (`companyId` de outra → 403 WORKSPACE_RECORD_COMPANY_DENIED) →
 * RBAC de leitura → perfil: quem não vê NENHUMA fonte dos blocos → 403 ACCESS_ACTION_DENIED. Depois: consulta estrita
 * (400 REPORT_QUERY_INVALID; 422 REPORT_PERIOD_INVALID / REPORT_PERIOD_TOO_LONG, até 366 dias; padrão: últimos 30 dias,
 * como a tela de hoje) → módulos ligados → UMA transação READ ONLY REPEATABLE READ com tempo-limite (503 REPORT_TIMEOUT)
 * com o acesso de quem vê. Resposta `{ summary: OperationalSummary }`.
 * Junção: `app.ts` chama `registerOperationalSummaryRoutes(app, reportsOperationalSummary)` depois de `registerAccessControl`.
 */
export type OperationalSummaryPluginDependencies = {
  /** Transação de leitura. Padrão: Postgres (`app.database`). */
  executor?: ReportReadExecutor;
  /** Leituras do resumo. Padrão: Postgres (na transação do motor). */
  reader?: OperationalSummaryReader;
  /** Relógio ("hoje" da empresa e "gerado em"). Padrão: o do sistema. */
  now?: () => Date;
  /** Fuso da empresa. Padrão: lido no Postgres (`companies.timezone`), antes da transação. */
  timeZoneOf?: ReportScopeDependencies['timeZoneOf'];
  /** Módulo ligado na empresa (e na licença). Padrão: `app.workspaceModuleAccess`. */
  moduleEnabled?: (scope: { tenantId: string; companyId: string }, moduleId: string) => Promise<boolean>;
  /** Tempo-limite da execução (padrão 15 s). */
  statementTimeoutMs?: number;
};

const QUERY_KEYS: ReadonlySet<string> = new Set(['preset', 'from', 'to', 'companyId']);
const DEFAULT_PRESET: PeriodPreset = 'ultimos_30_dias';

function single(query: Record<string, unknown>, field: string): string | undefined {
  const value = query[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new ReportEngineError('REPORT_QUERY_INVALID', { field });
  return value;
}

/** Consulta estrita: só `preset`, `from`, `to` (e o `companyId` já conferido na sessão). Período em dias, até 366. */
export function operationalSummaryPeriod(rawQuery: unknown, today: string): Period {
  const query = typeof rawQuery === 'object' && rawQuery !== null && !Array.isArray(rawQuery) ? (rawQuery as Record<string, unknown>) : {};
  for (const key of Object.keys(query)) {
    if (!QUERY_KEYS.has(key)) throw new ReportEngineError('REPORT_QUERY_INVALID', { field: key.slice(0, 64) });
  }
  const presetText = single(query, 'preset') ?? DEFAULT_PRESET;
  if (!(PERIOD_PRESETS as readonly string[]).includes(presetText)) throw new ReportEngineError('REPORT_QUERY_INVALID', { field: 'preset' });
  const from = single(query, 'from');
  const to = single(query, 'to');
  const period = resolvePeriod({ preset: presetText as PeriodPreset, ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) }, today);
  assertPeriodLimit(period, 'dia');
  return period;
}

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

const schema = {
  tags: ['Relatórios'],
  security: [{ bearerAuth: [] }],
  summary: 'Resumo operacional (calculado no servidor)',
  description: 'Consulta: preset (hoje | ontem | ultimos_7_dias | ultimos_30_dias | mes_atual | mes_anterior | trimestre_atual | ano_atual | ano_anterior | personalizado; '
    + 'padrão ultimos_30_dias), from e to (AAAA-MM-DD, só no personalizado; dias de negócio no fuso da empresa; até 366 dias). Devolve { summary } com os blocos '
    + 'clientes (totalCount, newCount), crm (openCount, wonCount, lostCount, conversionBp = ganhas ÷ (ganhas + perdidas) em pontos-base, null sem base; '
    + 'openValueCents), tarefas (openCount, overdueCount pelo dia da empresa), produtos (activeCount), conversas (pendingCount), financeiro (receivedCents do caixa, '
    + 'openCents e overdueCents em aberto — a regra do Início) e caixa (salesCents, salesCount das vendas concluídas do PDV). Bloco ausente = módulo desligado; '
    + 'null = sem acesso à fonte (nome em restricted); partial = parte cortada pelo acesso de quem vê. Traz metrics e metricBases (catálogo), limitações, '
    + 'generatedAt, dataAsOf (instante do retrato) e timeZone. Só leitura, numa transação READ ONLY REPEATABLE READ com tempo-limite.',
  response: {
    200: { description: 'Resumo operacional', type: 'object', additionalProperties: true },
    400: errorEnvelope(400, ['REPORT_QUERY_INVALID'], 'Campo desconhecido ou fora do formato na consulta'),
    401: errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão'),
    403: errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
      'O perfil não vê nenhuma fonte do resumo, falta a permissão de leitura de dados da empresa ou a empresa pedida não é a da sessão'),
    422: errorEnvelope(422, ['REPORT_PERIOD_INVALID', 'REPORT_PERIOD_TOO_LONG'], 'Período impossível ou longo demais (até 366 dias)'),
    503: errorEnvelope(503, ['REPORT_TIMEOUT'], 'O resumo demorou demais: escolha um período menor'),
  },
} as const;

export async function registerOperationalSummaryRoutes(app: FastifyInstance, dependencies: OperationalSummaryPluginDependencies = {}): Promise<void> {
  const now = dependencies.now ?? (() => new Date());
  const executor = dependencies.executor ?? postgresReportReadExecutor(app.database);
  const reader = dependencies.reader ?? postgresOperationalSummaryReader;
  const timeZoneOf = dependencies.timeZoneOf ?? postgresCompanyTimeZone(app.database);
  const moduleEnabled = dependencies.moduleEnabled ?? (async (scope: { tenantId: string; companyId: string }, moduleId: string) => {
    try {
      await app.workspaceModuleAccess.assertEnabled(scope, moduleId, { requireExternalReadiness: false });
      return true;
    } catch (error) {
      // Módulo desligado, fora da licença ou do plano (4xx): o bloco some. Falha do banco (5xx) sobe.
      const status = (error as { statusCode?: unknown })?.statusCode;
      if (typeof status === 'number' && status >= 400 && status < 500) return false;
      throw error;
    }
  });

  const accessFirst = async (request: FastifyRequest) => {
    reportSessionOf(request);
    await requireAnyAccess(request, OPERATIONAL_SOURCE_TARGETS);
  };

  app.get('/api/reports/indicators/operational-summary', { schema, preValidation: accessFirst }, async (request) => {
    const scope = await buildReportScope(request, { now, timeZoneOf });
    const period = operationalSummaryPeriod(request.query, scope.today);
    // Módulos lidos ANTES da transação do relatório (cada leitura com a sua conexão curta, nunca dentro do retrato).
    const modules = new Map<string, boolean>();
    const enabledBlocks = new Set<OperationalBlockKey>();
    for (const block of OPERATIONAL_BLOCKS) {
      for (const moduleId of OPERATIONAL_BLOCK_SOURCES[block].modules) {
        if (!modules.has(moduleId)) modules.set(moduleId, await moduleEnabled(scope, moduleId));
      }
      if (OPERATIONAL_BLOCK_SOURCES[block].modules.some((moduleId) => modules.get(moduleId) === true)) enabledBlocks.add(block);
    }
    const summary = await executor.run({
      tenantId: scope.tenantId, companyId: scope.companyId, businessUnitIds: scope.businessUnitIds,
      statementTimeoutMs: dependencies.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS,
    }, (snapshot) => summarizeOperational({ ctx: reportRunContextOf(scope, snapshot, now()), period, enabledBlocks, reader }));
    return successResponse({ summary }, request.id);
  });
}
