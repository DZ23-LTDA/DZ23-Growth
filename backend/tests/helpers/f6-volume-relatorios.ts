import { Client as PgClient, type Client } from 'pg';

import { AuditTrailService } from '../../api/src/audit-trail/audit-trail.service.js';
import { DrizzleAuditTrailRepository } from '../../api/src/audit-trail/audit-trail.repository.js';
import { DATASET_WORKSPACE_MODULE } from '../../api/src/plugins/reports-builder.js';
import { postgresReportExportBackend } from '../../api/src/reports/export/export.repository.js';
import { ReportExportService } from '../../api/src/reports/export/export.service.js';
import { postgresReportReadExecutor, reportRunContextOf, reportScopeOf, runReport } from '../../api/src/reports/engine/index.js';
import { datasetByKey } from '../../api/src/reports/builder/datasets/index.js';
import { definitionExportResolver } from '../../api/src/reports/builder/definition-export.js';
import { DEFAULT_BUILDER_LOOKUP, runDefinition } from '../../api/src/reports/builder/run-definition.js';
import { postgresDefinitionsRepository } from '../../api/src/reports/views/index.js';
import { postgresCustomerHealthReader } from '../../api/src/reports/indicators/customer-health.reader.js';
import { HEALTH_SOURCES, customerHealth } from '../../api/src/reports/indicators/customer-health.service.js';
import { REPORTS_LIBRARY } from '../../api/src/reports/library/index.js';
import { VOLUME_NOW, VOLUME_PERIOD, VOLUME_TIME_ZONE, generateReportsVolume, volumeId } from '../../scripts/relatorios/gerar-volume-sintetico.js';

import type { EffectiveAccess } from '../../api/src/access-control/access.types.js';
import type { DatabaseService } from '../../api/src/database/index.js';
import type { HealthSource } from '../../api/src/reports/indicators/customer-health.service.js';
import type { ReportReadExecutor, ReportScope } from '../../api/src/reports/engine/index.js';

/*
 * F6-H2: o que se mede sobre o volume SINTETICO, num lugar só. O teste de tempo, o teste de planos e a medição da evidência usam a
 * MESMA lista, para não medir uma coisa e provar outra.
 */
export const REPORT_BUDGET_MS = 2_000;

/** Tabelas grandes que o plano da H2 proíbe ler inteiras (linha 1463 do plano da F6). */
export const NO_SEQ_SCAN_TABLES = ['fin_ledger_entries', 'sales_documents', 'sales_document_items', 'inventory_stock_movements', 'purchase_receipts'] as const;

const OWNER: EffectiveAccess = { profileId: 'teste', profileName: 'Dono SINTETICO', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };

export interface VolumeCase {
  name: string;
  /** Lista de detalhe: mede também a página 200. */
  paged?: true;
  /** Orçamento próprio, quando há decisão registrada; sem ele vale `REPORT_BUDGET_MS`. */
  budgetMs?: number;
  run(executor: ReportReadExecutor, options?: { page?: number; pageSize?: number; statementTimeoutMs?: number }): Promise<unknown>;
}

export function volumeScope(label = 'padrao'): ReportScope {
  return reportScopeOf({
    tenantId: volumeId(label, 'tenant'), companyId: volumeId(label, 'company'), actorId: 'u-1', access: OWNER, memberBusinessUnitIds: [], timeZone: VOLUME_TIME_ZONE, now: VOLUME_NOW,
  });
}

/** Variantes de cada relatório: a consulta muda com o agrupamento, então cada uma é medida. */
const LIBRARY_VARIANTS: Readonly<Record<string, ReadonlyArray<Record<string, string>>>> = {
  compras: [{}, { agruparPor: 'produto' }, { agruparPor: 'mes' }],
  cmv: [{}, { agruparPor: 'origem' }, { agruparPor: 'mes' }],
  contratos: [{}, { agruparPor: 'cliente' }],
  dre_gerencial: [{}, { basis: 'caixa' }],
  fluxo_caixa: [{ granularity: 'mes' }, { granularity: 'dia' }],
  vendas: [{}, { agruparPor: 'dia' }, { agruparPor: 'mes' }, { agruparPor: 'vendedor' }, { agruparPor: 'cliente' }, { agruparPor: 'item' }],
  estoque: [{}, { incluirAnalises: 'true' }],
};
const MONTH = { from: '2027-03-01', to: '2027-03-31' };
/** Os que somam a venda inteira também são medidos em um mês só, que é o uso do dia a dia. */
const MONTH_VARIANTS: Readonly<Record<string, ReadonlyArray<Record<string, string>>>> = { vendas: [{}, { agruparPor: 'item' }], indicadores: [{}], cmv: [{}] };
/** R-F6-64: vendas por item em 12 meses pode levar até 3,5 s (em um mês vale o orçamento comum). */
const BUDGETS: Readonly<Record<string, number>> = { 'vendas agruparPor=item': 3_500 };
const PAGED = new Set(['movimentacoes_estoque', 'contas_do_periodo', 'oportunidades', 'tarefas', 'atendimentos', 'vendas_do_caixa']);

const BUILDER: ReadonlyArray<{ dataset: string; dimensions: string[]; measures: string[]; period?: { from: string; to: string } }> = [
  { dataset: 'vendas_itens', dimensions: ['produto'], measures: ['faturamento_liquido', 'vendas_quantidade', 'quantidade_itens'] },
  { dataset: 'vendas_itens', dimensions: ['mes', 'canal'], measures: ['faturamento_liquido'] },
  { dataset: 'vendas_itens', dimensions: ['dia'], measures: ['faturamento_liquido'] },
  { dataset: 'vendas_itens', dimensions: ['dia', 'produto'], measures: ['faturamento_liquido', 'quantidade_itens'] },
  // Achado da revisão 1B: um mês só (cerca de 4.000 vendas), por dia.
  { dataset: 'vendas_itens', dimensions: ['dia'], measures: ['faturamento_liquido'], period: MONTH },
  { dataset: 'titulos_financeiros', dimensions: ['situacao', 'vencimento_mes'], measures: ['valor_parcelas', 'em_aberto', 'parcelas_quantidade'] },
  { dataset: 'movimentos_estoque', dimensions: ['produto'], measures: ['quantidade_movimentada', 'valor_estoque'] },
  { dataset: 'compras_recebimentos', dimensions: ['fornecedor'], measures: ['valor_recebido', 'quantidade_recebida', 'recebimentos_quantidade'] },
  { dataset: 'contratos', dimensions: ['cliente'], measures: ['valor_faturado', 'cobrancas_quantidade'] },
];

export function volumeCases(scope: ReportScope = volumeScope()): VolumeCase[] {
  const now = () => VOLUME_NOW;
  const library = REPORTS_LIBRARY.flatMap((report) => [
    ...(LIBRARY_VARIANTS[report.key] ?? [{}]).map((variant) => ({ variant, period: VOLUME_PERIOD as { from: string; to: string }, suffix: '' })),
    ...(MONTH_VARIANTS[report.key] ?? []).map((variant) => ({ variant, period: MONTH, suffix: ' (1 mês)' })),
  ].map(({ variant, period, suffix }) => ({ variant, period, name: [report.key, ...Object.entries(variant).map(([key, value]) => `${key}=${value}`)].join(' ') + suffix })).map(({ variant, period, name }): VolumeCase => ({
    name,
    ...(BUDGETS[name] ? { budgetMs: BUDGETS[name] } : {}),
    ...(PAGED.has(report.key) ? { paged: true as const } : {}),
    run: (executor, options = {}) => runReport(report, scope, {
      preset: 'personalizado', ...period, ...variant, ...(options.page ? { page: String(options.page) } : {}), ...(options.pageSize ? { pageSize: String(options.pageSize) } : {}),
    }, { executor, now, ...(options.statementTimeoutMs ? { statementTimeoutMs: options.statementTimeoutMs } : {}) }),
  })));
  const builder = BUILDER.map(({ dataset, period = VOLUME_PERIOD, ...fields }): VolumeCase => ({
    name: `construtor ${dataset} por ${fields.dimensions.join('+')}${period === VOLUME_PERIOD ? '' : ' (1 mês)'}`,
    run: (executor, options = {}) => runDefinition({ dataset: datasetByKey(dataset)!, definition: { dataset, ...fields, period }, scope, title: 'Volume SINTETICO' },
      { executor, now, ...(options.statementTimeoutMs ? { statementTimeoutMs: options.statementTimeoutMs } : {}) }),
  }));
  const health: VolumeCase = {
    name: 'saude do cliente',
    run: (executor, options = {}) => executor.run({
      tenantId: scope.tenantId, companyId: scope.companyId, businessUnitIds: scope.businessUnitIds, statementTimeoutMs: options.statementTimeoutMs ?? 15_000,
    }, (snapshot) => customerHealth({
      ctx: reportRunContextOf(scope, snapshot, VOLUME_NOW), query: { page: options.page ?? 1, pageSize: 50 }, enabledSources: new Set<HealthSource>(HEALTH_SOURCES), reader: postgresCustomerHealthReader,
    })),
  };
  return [...library, ...builder, health];
}

export interface CapturedQuery { text: string; values: unknown[] }

/**
 * As consultas que `work` manda ao banco, como saíram (texto e parâmetros). O `query` do cliente é trocado só durante a chamada;
 * nada mais pode usar o banco neste processo enquanto isso.
 */
export async function captureQueries(work: () => Promise<unknown>): Promise<CapturedQuery[]> {
  const captured: CapturedQuery[] = [];
  const prototype = PgClient.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const original = prototype.query;
  prototype.query = function capture(this: unknown, ...args: unknown[]) {
    const [config, values] = args as [string | { text?: string; values?: unknown[] }, unknown];
    const text = typeof config === 'string' ? config : config?.text;
    if (text && /^\s*(select|with)\b/iu.test(text) && /\bfrom\s+"?public/iu.test(text)) {
      captured.push({ text, values: Array.isArray(values) ? values : (typeof config === 'object' ? config.values ?? [] : []) });
    }
    return original.apply(this, args);
  };
  try {
    await work();
  } finally {
    prototype.query = original;
  }
  return captured;
}

export interface PlanNode { 'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; 'Parallel Aware'?: boolean; Plans?: PlanNode[]; [key: string]: unknown }

/** O plano de cada consulta, no mesmo papel e escopo do relatório (o RLS muda o plano). `analyze` executa e mede. */
export async function explainQueries(client: Client, scope: ReportScope, queries: readonly CapturedQuery[], options: { analyze?: boolean } = {}): Promise<Array<{ query: string; plan: PlanNode; executionMs: number | null }>> {
  const plans: Array<{ query: string; plan: PlanNode; executionMs: number | null }> = [];
  await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true), set_config('dz23.business_unit_ids', '', true), set_config('statement_timeout', '60000', true)", [scope.tenantId, scope.companyId]);
    for (const { text, values } of queries) {
      const explain = async (mode: string) => (await client.query<{ 'QUERY PLAN': Array<{ Plan: PlanNode; 'Execution Time'?: number }> }>(`EXPLAIN (FORMAT JSON${mode}) ${text}`, values)).rows[0]!['QUERY PLAN'][0]!;
      await client.query('SAVEPOINT plano');
      // Consulta que passa de 60 s fica só com o plano estimado (`executionMs` nulo).
      const root = await explain(options.analyze ? ', ANALYZE, BUFFERS' : '').catch(async () => {
        await client.query('ROLLBACK TO SAVEPOINT plano');
        return explain('');
      });
      plans.push({ query: text.replace(/\s+/gu, ' ').trim(), plan: root.Plan, executionMs: root['Execution Time'] ?? null });
    }
  } finally {
    await client.query('ROLLBACK');
  }
  return plans;
}

export function walkPlan(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(walkPlan)];
}

export const volumeExecutor = (database: DatabaseService): ReportReadExecutor => postgresReportReadExecutor(database);

/** Percentil 95 por posição (com 5 execuções, a pior delas). */
export function p95(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
}

export interface VolumeExport { status: string; rows: number; bytes: number; elapsedMs: number; rssBeforeBytes: number; rssPeakBytes: number }

/** Relatório personalizado que passa de 40.000 linhas em poucos meses: item vendido por dia e produto. */
async function volumeDefinition(database: DatabaseService, scope: ReportScope, period: { from: string; to: string }): Promise<string> {
  const repository = postgresDefinitionsRepository(database);
  const id = volumeId('padrao', 'relatorio-personalizado');
  await repository.transaction(scope, async (tx) => {
    if (await repository.findDefinition(tx, scope, id)) return;
    await repository.createDefinition(tx, scope, {
      id, ownerId: scope.actorId, name: 'Itens por dia e produto SINTETICO', description: null, datasetKey: 'vendas_itens', idempotencyKey: null, requestFingerprint: null, actorId: scope.actorId, at: VOLUME_NOW,
      definition: { dataset: 'vendas_itens', dimensions: ['dia', 'produto'], measures: ['faturamento_liquido', 'quantidade_itens'], period, comparison: 'nenhuma' },
    });
  });
  return id;
}

/** Pede e gera uma exportação em CSV pelo mesmo caminho do trabalhador, com o pico de memória do processo (medido a cada 20 ms). `personalizado` = o do construtor. */
export async function runVolumeExport(database: DatabaseService, reportKey: string, period: { from: string; to: string }): Promise<VolumeExport> {
  const scope = volumeScope();
  const source = reportKey === 'personalizado'
    ? { kind: 'personalizado' as const, definitionId: await volumeDefinition(database, scope, period) }
    : { kind: 'biblioteca' as const, reportKey };  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
  const audit = { sink: trail, request: { id: 'f6-h2-volume' } };
  const service = new ReportExportService({
    backend: postgresReportExportBackend(database), executor: postgresReportReadExecutor(database), reports: REPORTS_LIBRARY, clock: () => VOLUME_NOW, metricLookup: DEFAULT_BUILDER_LOOKUP,
    definitions: definitionExportResolver({ repository: postgresDefinitionsRepository(database), workspaceModuleOf: (dataset) => DATASET_WORKSPACE_MODULE[dataset.module] }),
    storage: { async putObject() { /* o arquivo não interessa à medida */ }, async deleteObject() { /* idem */ }, async createSignedDownloadUrl() { return 'https://exemplo.test/arquivo'; } },
  });
  const { export: requested } = await service.requestExport({ scope, audit }, { source, query: { preset: 'personalizado', ...period }, format: 'csv' });
  const rssBeforeBytes = process.memoryUsage().rss;
  let rssPeakBytes = rssBeforeBytes;
  const watch = setInterval(() => { rssPeakBytes = Math.max(rssPeakBytes, process.memoryUsage().rss); }, 20);
  const startedAt = performance.now();
  try {
    await service.generatePending({ scope: { tenantId: scope.tenantId, companyId: scope.companyId, timeZone: scope.timeZone }, now: VOLUME_NOW, audit, requesterAccess: async () => ({ access: OWNER, businessUnitIds: [] }) });
  } finally {
    clearInterval(watch);
  }
  const elapsedMs = performance.now() - startedAt;
  const { export: done } = await service.get({ scope, audit }, requested.id);
  return { status: done.status, rows: done.rowCount ?? 0, bytes: done.byteSize ?? 0, elapsedMs, rssBeforeBytes, rssPeakBytes: Math.max(rssPeakBytes, process.memoryUsage().rss) };
}
/** Garante o volume das empresas pedidas (cada uma leva cerca de 3 minutos na primeira vez). O gerador recusa banco que não seja desta máquina. */
export async function ensureReportsVolume(migrator: Client, labels: readonly string[] = ['padrao']): Promise<void> {
  for (const label of labels) {
    const { rows } = await migrator.query<{ existe: boolean }>('SELECT EXISTS (SELECT 1 FROM public.tenants WHERE id = $1::uuid) AS existe', [volumeId(label, 'tenant')]);
    if (!rows[0]!.existe) await generateReportsVolume(migrator, { scale: 1, label });
  }
}