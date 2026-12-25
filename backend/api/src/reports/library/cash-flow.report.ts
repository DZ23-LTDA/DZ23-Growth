import { z } from 'zod';

import { CARD_BALANCE_NOTE, CARD_NOTE } from '../../../../shared/src/report-metric-texts.js';
import { assertSafeCents, sumCents } from '../../../../shared/src/money.js';
import { decideAccess } from '../../access-control/access-policy.js';
import { CashFlowService, MAX_CASH_FLOW_ACCOUNTS, PostgresCashFlowRepository } from '../../finance/cash-flow/index.js';
import { titleVisibilities } from '../../finance/ledger/title-visibility.js';
import { FINANCE_METRICS } from '../catalog/metrics/financeiro.metrics.js';
import { buildReportResult, metricLookupOf, pageOf, reportFiltersSchema } from '../engine/index.js';
import { wholeMonthsOf } from './dre.report.js';

import type { AccessDecision } from '../../access-control/access-policy.js';
import type { EffectiveAccess } from '../../access-control/access.types.js';
import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { CashFlowRepository, CashFlowRow, CashFlowVisibility } from '../../finance/cash-flow/index.js';
import type { TitleVisibility } from '../../finance/ledger/ledger.types.js';
import type { LibraryReport, ReportColumn, ReportResult, ReportRunContext } from '../types.js';

/*
 * F6-C4 (REQ-F6-002, REQ-F6-029, REQ-F6-048, REQ-F6-023; ADR-0009 §2.1 e §2.3): o FLUXO DE CAIXA na biblioteca.
 *
 * - É um ADAPTADOR do `CashFlowService` da F3-B6 (`finance/cash-flow/*`), sem recalcular nada: o mesmo serviço, o mesmo
 *   repositório (Postgres: `PostgresCashFlowRepository`) e a mesma visibilidade de títulos da rota
 *   `GET /api/finance/cash-flow` (`plugins/finance-cash-flow.ts`, que continua igual). O teste de equivalência compara as
 *   linhas, o parcial e a conferência.
 * - Uma conexão só: o serviço lê na transação do motor (`ctx.tx`, READ ONLY REPEATABLE READ); "hoje" (o corte do
 *   vencido e do previsto) sai do relógio do motor (`ctx.generatedAt`) no fuso da empresa, lido pelo serviço.
 * - Acesso = o da rota antiga: contas bancárias: ver E (contas a receber: ver OU contas a pagar: ver). Conta fora do
 *   escopo, centro de custo restrito, "só os seus" e direção sem acesso somam só o visível e vêm `partial: true`.
 * - Visão: `granularity` `dia` (o período pedido, até 366 dias pelo motor) ou `mes` (meses inteiros; mês incompleto →
 *   422 REPORT_PERIOD_INVALID). `semana` não existe no fluxo da F3 → 400.
 * - Métricas (`financeiro.metrics.ts`): entradas e saídas realizadas e previstas (caixa) e o saldo das contas no fim do
 *   período (posição = saldo final realizado do último período).
 * - Conferência: realizado (Σ entradas − Σ saídas) × Σ das linhas de caixa do razão (a conferência do próprio serviço).
 * - Sem unidade de negócio: o financeiro não tem unidade; a limitação diz isso.
 */

export const CASH_FLOW_REPORT_KEY = 'fluxo_caixa';
export const CASH_FLOW_REPORT_TITLE = 'Fluxo de caixa';
/** Módulo do catálogo de módulos (o Financeiro); ramo sem financeiro não vê o fluxo (DEC-63). */
export const CASH_FLOW_REPORT_MODULE = 'finance';

const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Lista de contas da URL: array ou texto separado por vírgula; vazio = todas as visíveis. */
const accountList = z.preprocess(
  (value) => {
    if (value === undefined || value === null) return [];
    if (typeof value === 'string') return value.split(',').map((item) => item.trim()).filter((item) => item.length > 0);
    return value;
  },
  z.array(z.string().regex(UUID_TEXT, { error: 'Filtro de conta: use identificadores válidos (uuid), separados por vírgula.' }))
    .max(MAX_CASH_FLOW_ACCOUNTS, { error: `Filtro de conta: escolha no máximo ${MAX_CASH_FLOW_ACCOUNTS} contas.` }),
);

/** Filtros: os comuns (resolvidos pelo motor), com a visão só por dia ou por mês, e as contas, como a rota antiga. */
export const cashFlowFiltersSchema = reportFiltersSchema({
  granularity: z.enum(['dia', 'mes'], { error: 'Visão do fluxo de caixa: escolha dia ou mes.' }),
  bankAccountIds: accountList,
});

export type CashFlowFilters = z.output<typeof cashFlowFiltersSchema>;

/** De onde o adaptador lê: o repositório da F3 e a transação em que ele roda (a do motor, no Postgres). */
export interface CashFlowReadSource<Tx> {
  repository: CashFlowRepository<Tx>;
  txOf(ctx: ReportRunContext): Tx;
}

/** Postgres: o repositório da F3 na transação de leitura do motor. */
export const postgresCashFlowSource: CashFlowReadSource<DatabaseTransaction> = Object.freeze({
  repository: new PostgresCashFlowRepository(),
  txOf: (ctx: ReportRunContext) => ctx.tx,
});

const lookup = metricLookupOf(FINANCE_METRICS);
const METRIC_KEYS = ['fluxo_entradas_realizadas', 'fluxo_saidas_realizadas', 'fluxo_previsto_entradas', 'fluxo_previsto_saidas', 'saldo_contas'] as const;

const LIMITATIONS: readonly string[] = Object.freeze([
  'Mesmos números do fluxo de caixa do Financeiro: a biblioteca chama o mesmo serviço, com o mesmo perfil.',
  'Realizado = linhas de caixa do razão financeiro; previsto = parcelas em aberto pelo vencimento ajustado ao próximo dia útil.',
  CARD_NOTE,
  `No saldo final realizado: ${CARD_BALANCE_NOTE}`,
  'Parcela vencida antes de hoje não entra no previsto (aparece como vencida na tela do fluxo de caixa do Financeiro).',
  'Transferência entre contas do relatório se anula; com uma conta filtrada, aparece como entrada ou saída.',
  'Sem unidade de negócio: o financeiro soma a empresa inteira ou as contas, os centros de custo e os títulos que o seu perfil vê.',
]);
const PARTIAL_LIMITATION = 'Parcial pelo seu acesso: só as contas, os centros de custo e os títulos que o seu perfil vê.';

/** A mesma regra do `GET /api/finance/cash-flow`: contas bancárias: ver E (a receber: ver OU a pagar: ver). */
function cashFlowAccess(actorId: string, access: EffectiveAccess): AccessDecision {
  const accounts = decideAccess(actorId, access, { resource: 'bank_accounts', action: 'view' });
  if (!accounts.allowed) return accounts;
  const titles = [decideAccess(actorId, access, { resource: 'finance_receivables', action: 'view' }),
    decideAccess(actorId, access, { resource: 'finance_payables', action: 'view' })];
  return titles.some((decision) => decision.allowed) ? { allowed: true } : { allowed: false, code: 'ACCESS_ACTION_DENIED' };
}

/** A mesma visibilidade da rota antiga (`visibilityOf` de `plugins/finance-cash-flow.ts`): a visão de títulos por direção. */
export function cashFlowVisibilityOf(actorId: string, access: EffectiveAccess): CashFlowVisibility {
  const titles = titleVisibilities(actorId, access);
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

const COLUMNS_AFTER_PERIOD: readonly ReportColumn[] = Object.freeze([
  { key: 'openingCents', label: 'Saldo inicial', kind: 'centavos' },
  { key: 'realizedInCents', label: 'Entradas realizadas', kind: 'centavos', metricKey: 'fluxo_entradas_realizadas' },
  { key: 'realizedOutCents', label: 'Saídas realizadas', kind: 'centavos', metricKey: 'fluxo_saidas_realizadas' },
  { key: 'plannedInCents', label: 'Entradas previstas', kind: 'centavos', metricKey: 'fluxo_previsto_entradas' },
  { key: 'plannedOutCents', label: 'Saídas previstas', kind: 'centavos', metricKey: 'fluxo_previsto_saidas' },
  { key: 'closingRealizedCents', label: 'Saldo final realizado', kind: 'centavos', metricKey: 'saldo_contas' },
  { key: 'closingProjectedCents', label: 'Saldo final projetado', kind: 'centavos' },
] satisfies ReportColumn[]);

const total = (rows: readonly CashFlowRow[], field: 'realizedInCents' | 'realizedOutCents' | 'plannedInCents' | 'plannedOutCents'): number =>
  sumCents(rows.map((row) => row[field]));

export function createCashFlowReport<Tx>(source: CashFlowReadSource<Tx>): LibraryReport<CashFlowFilters, CashFlowRow> {
  return {
    key: CASH_FLOW_REPORT_KEY,
    title: CASH_FLOW_REPORT_TITLE,
    module: CASH_FLOW_REPORT_MODULE,
    access: cashFlowAccess,
    filters: cashFlowFiltersSchema,
    async run(ctx: ReportRunContext, filters: CashFlowFilters): Promise<ReportResult<CashFlowRow>> {
      const period = filters.period;
      if (filters.granularity === 'mes') wholeMonthsOf(period, 'O fluxo de caixa por mês');
      const visibility = cashFlowVisibilityOf(ctx.actorId, ctx.access);
      const service = new CashFlowService({ repository: source.repository, now: () => new Date(ctx.generatedAt) });
      const report = await service.cashFlow(source.txOf(ctx), { tenantId: ctx.tenantId, companyId: ctx.companyId }, visibility, {
        from: period.from, to: period.to, granularity: filters.granularity,
        ...(filters.bankAccountIds.length === 0 ? {} : { bankAccountIds: filters.bankAccountIds }),
      });

      const realizedIn = total(report.rows, 'realizedInCents');
      const realizedOut = total(report.rows, 'realizedOutCents');
      const last = report.rows.at(-1);
      const totals: Record<string, number | null> = {
        fluxo_entradas_realizadas: realizedIn,
        fluxo_saidas_realizadas: realizedOut,
        fluxo_previsto_entradas: total(report.rows, 'plannedInCents'),
        fluxo_previsto_saidas: total(report.rows, 'plannedOutCents'),
        saldo_contas: last ? last.closingRealizedCents : null,
      };
      const net = assertSafeCents(realizedIn - realizedOut);
      const { rows, page } = pageOf(report.rows, { page: filters.page, pageSize: filters.pageSize });
      const columns: ReportColumn[] = [
        { key: 'period', label: filters.granularity === 'dia' ? 'Dia' : 'Mês', kind: filters.granularity === 'dia' ? 'data' : 'texto' },
        ...COLUMNS_AFTER_PERIOD.map((column) => ({ ...column })),
      ];

      return buildReportResult(ctx, {
        reportKey: CASH_FLOW_REPORT_KEY,
        title: CASH_FLOW_REPORT_TITLE,
        period,
        columns,
        rows,
        page,
        totals,
        reconciliation: [{
          label: 'Fluxo realizado (entradas − saídas) × razão de caixa',
          reportCents: net,
          sourceCents: report.ledgerCheck.ledgerCashCents,
          differenceCents: assertSafeCents(net - report.ledgerCheck.ledgerCashCents),
          source: 'Razão financeiro, linhas de caixa visíveis nas contas do relatório, no período',
        }],
        metrics: [...METRIC_KEYS],
        partial: report.partial,
        restricted: [],
        limitations: [...LIMITATIONS, ...(report.partial ? [PARTIAL_LIMITATION] : [])],
      }, lookup);
    },
  };
}

/** O fluxo de caixa da biblioteca, no Postgres (linha da junção em `reports/library/index.ts`). */
export const cashFlowReport = createCashFlowReport(postgresCashFlowSource);
