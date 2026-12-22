import { requireAccess } from '../access-control/require-access.js';
import { successResponse } from '../core/responses.js';
import {
  DEFAULT_STATEMENT_TIMEOUT_MS, ReportEngineError, buildReportScope, postgresCompanyTimeZone, postgresReportReadExecutor, reportRunContextOf, reportSessionOf,
} from '../reports/engine/index.js';
import { postgresCustomerHealthReader } from '../reports/indicators/customer-health.reader.js';
import { HEALTH_BANDS, HEALTH_SOURCES, HEALTH_SOURCE_MODULES, customerHealth } from '../reports/indicators/customer-health.service.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ReportReadExecutor, ReportScopeDependencies } from '../reports/engine/index.js';
import type { CustomerHealthReader } from '../reports/indicators/customer-health.reader.js';
import type { CustomerHealthQuery, HealthBand, HealthSource } from '../reports/indicators/customer-health.service.js';

/**
 * F6-I2 (REQ-F6-039): saúde do cliente calculada no SERVIDOR, sempre com `estimate: true`.
 *
 *   GET /api/reports/indicators/customer-health?page&pageSize&faixa&busca
 *
 * Só leitura. Ordem (ADR-0009 §2.6), no `preValidation`, ANTES de ler a consulta: sessão (401) → empresa ativa da sessão
 * (403) → RBAC de leitura → perfil com clientes: ver E relatórios: ver (403). Depois: consulta estrita (400) → módulos
 * ligados → UMA transação READ ONLY REPEATABLE READ com tempo-limite (503 REPORT_TIMEOUT), com o acesso de quem vê.
 * Pesos e ajustes manuais são gravados pela rota que já existe (`/api/health-score-settings`, com trilha).
 * Junção: `app.ts` chama `registerCustomerHealthRoutes(app, customerHealth)` depois de `registerAccessControl`.
 */
export type CustomerHealthPluginDependencies = {
  /** Transação de leitura. Padrão: Postgres (`app.database`). */
  executor?: ReportReadExecutor;
  /** Leituras. Padrão: Postgres (na transação do motor). */
  reader?: CustomerHealthReader;
  now?: () => Date;
  timeZoneOf?: ReportScopeDependencies['timeZoneOf'];
  /** Módulo ligado na empresa (e na licença). Padrão: `app.workspaceModuleAccess`. */
  moduleEnabled?: (scope: { tenantId: string; companyId: string }, moduleId: string) => Promise<boolean>;
  statementTimeoutMs?: number;
};

const QUERY_KEYS: ReadonlySet<string> = new Set(['page', 'pageSize', 'faixa', 'busca', 'companyId']);
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;
const MAX_PAGE = 1_000_000;
const MAX_SEARCH = 120;

/** Consulta estrita: só `page`, `pageSize`, `faixa` e `busca` (e o `companyId` já conferido na sessão). */
export function customerHealthQuery(rawQuery: unknown): CustomerHealthQuery {
  const query = typeof rawQuery === 'object' && rawQuery !== null && !Array.isArray(rawQuery) ? (rawQuery as Record<string, unknown>) : {};
  const invalid = (field: string): never => { throw new ReportEngineError('REPORT_QUERY_INVALID', { field: field.slice(0, 64) }); };
  for (const [key, value] of Object.entries(query)) {
    if (!QUERY_KEYS.has(key) || typeof value !== 'string') invalid(key);
  }
  const positive = (field: 'page' | 'pageSize', fallback: number, max: number): number => {
    const text = query[field];
    if (text === undefined) return fallback;
    const value = typeof text === 'string' && /^[1-9]\d{0,8}$/u.test(text) ? Number(text) : Number.NaN;
    return value <= max ? value : invalid(field);
  };
  const { faixa } = query;
  if (faixa !== undefined && !(HEALTH_BANDS as readonly unknown[]).includes(faixa)) invalid('faixa');
  const busca = typeof query.busca === 'string' ? query.busca.trim() : '';
  if (busca.length > MAX_SEARCH) invalid('busca');
  return {
    page: positive('page', 1, MAX_PAGE), pageSize: positive('pageSize', DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE),
    ...(faixa === undefined ? {} : { faixa: faixa as HealthBand }), ...(busca === '' ? {} : { busca }),
  };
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
  summary: 'Saúde do cliente (Estimativa, calculada no servidor)',
  description: `Consulta: page (a partir de 1), pageSize (1 a ${MAX_PAGE_SIZE}; padrão ${DEFAULT_PAGE_SIZE}), faixa (${HEALTH_BANDS.join(' | ')}) e busca (parte do nome, sem diferenciar acento). `
    + 'Devolve { customerHealth } com estimate: true; items (do menor para o maior: score inteiro de 0 a 100, faixa, calculatedScore, manualOverride e os fatores engajamento, '
    + 'financeiro, atendimento e recencia com value, weight, neutral e restricted), total e pageCount do filtro, summary da carteira inteira (customerCount, averageScore, faixas), '
    + 'config (pesos inteiros e limites da empresa), limitations, restricted (fontes fora do acesso de quem vê) e partial. Fator sem dado vale 50. Só leitura.',
  response: {
    200: { description: 'Saúde do cliente', type: 'object', additionalProperties: true },
    400: errorEnvelope(400, ['REPORT_QUERY_INVALID'], 'Campo desconhecido ou fora do formato na consulta'),
    401: errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão'),
    403: errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
      'O perfil não vê clientes ou relatórios, falta a permissão de leitura de dados da empresa ou a empresa pedida não é a da sessão'),
    503: errorEnvelope(503, ['REPORT_TIMEOUT'], 'A leitura demorou demais: tente de novo em instantes'),
  },
} as const;

export async function registerCustomerHealthRoutes(app: FastifyInstance, dependencies: CustomerHealthPluginDependencies = {}): Promise<void> {
  const now = dependencies.now ?? (() => new Date());
  const executor = dependencies.executor ?? postgresReportReadExecutor(app.database);
  const reader = dependencies.reader ?? postgresCustomerHealthReader;
  const timeZoneOf = dependencies.timeZoneOf ?? postgresCompanyTimeZone(app.database);
  const moduleEnabled = dependencies.moduleEnabled ?? (async (scope: { tenantId: string; companyId: string }, moduleId: string) => {
    try {
      await app.workspaceModuleAccess.assertEnabled(scope, moduleId, { requireExternalReadiness: false });
      return true;
    } catch (error) {
      // Módulo desligado, fora da licença ou do plano (4xx): a fonte não entra. Falha do banco (5xx) sobe.
      const status = (error as { statusCode?: unknown })?.statusCode;
      if (typeof status === 'number' && status >= 400 && status < 500) return false;
      throw error;
    }
  });

  const accessFirst = async (request: FastifyRequest) => {
    reportSessionOf(request);
    await requireAccess(request, { resource: 'customers', action: 'view' });
    await requireAccess(request, { resource: 'reports', action: 'view' });
  };

  app.get('/api/reports/indicators/customer-health', { schema, preValidation: accessFirst }, async (request) => {
    const query = customerHealthQuery(request.query);
    const scope = await buildReportScope(request, { now, timeZoneOf });
    // Módulos lidos ANTES da transação do relatório (cada leitura com a sua conexão curta, nunca dentro do retrato).
    const enabledSources = new Set<HealthSource>();
    for (const source of HEALTH_SOURCES) if (await moduleEnabled(scope, HEALTH_SOURCE_MODULES[source])) enabledSources.add(source);
    const result = await executor.run({
      tenantId: scope.tenantId, companyId: scope.companyId, businessUnitIds: scope.businessUnitIds,
      statementTimeoutMs: dependencies.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS,
    }, (snapshot) => customerHealth({ ctx: reportRunContextOf(scope, snapshot, now()), query, enabledSources, reader }));
    return successResponse({ customerHealth: result }, request.id);
  });
}
