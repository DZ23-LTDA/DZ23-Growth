import { z } from 'zod';

import { zonedInstant } from '../../../../shared/src/business-date.js';
import { assertSafeCents } from '../../../../shared/src/money.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { decideAccess } from '../../access-control/access-policy.js';
import { contractAmountCents } from '../../recurring-contracts/contracts.service.js';
import { metricByKey } from '../catalog/index.js';
import { buildReportResult, reportFiltersSchema, reportOwnOnly } from '../engine/index.js';
import { BILLING_FREQUENCIES, postgresContractsReader } from './contracts.reader.js';

import type { BusinessDate, Period } from '../../../../shared/src/report-period.js';
import type { MetricLookup } from '../engine/index.js';
import type { LibraryReport, ReconciliationLine, ReportColumn, ReportResult, ReportRunContext } from '../types.js';
import type { BillingFrequency, ContractFact, ContractsReader, ContractsReaderQuery } from './contracts.reader.js';

/*
 * F6-C3 (REQ-F6-007, REQ-F6-034, REQ-F6-025; ADR-0009 §2.3 e §2.5): relatório de CONTRATOS RECORRENTES da biblioteca.
 *
 * - Acesso = o da fonte: `contracts.view` (a mesma decisão das telas de contratos; "só os seus" vira recorte pelo dono do
 *   contrato). O FATURADO e a conferência exigem também `finance_receivables.view` da empresa inteira (sem "só os seus" e
 *   sem centro de custo ou conta restritos); sem isso, `faturadoCents` sai `null`, `restricted: ['finance_receivables']` e
 *   nada do financeiro é lido.
 * - Unidade: contratos não têm unidade de negócio → o relatório soma a empresa inteira (limitação escrita).
 * - Métricas (catálogo `contratos.metrics.ts`): receita recorrente mensal e contratos ativos (POSIÇÃO no último dia do
 *   período), contratos encerrados e receita recorrente perdida (COMPETÊNCIA do encerramento) e faturado (COMPETÊNCIA da
 *   cobrança). A receita recorrente é o valor vigente do contrato ÷ meses da periodicidade, arredondado POR CONTRATO pela
 *   NBR 5891 (`divideRoundHalfEven`); o valor vigente sai dos mesmos totais da venda (`contractAmountCents`, fonte única)
 *   e, antes de um reajuste aplicado, é o valor de antes do reajuste.
 * - Conferência: faturado × Σ títulos a receber de origem contrato (não cancelados) ligados às cobranças da competência;
 *   diferença ≠ 0 aparece no envelope (nunca é escondida).
 * - Contrato do motor da B2: o motor resolve período, comparação, granularidade e página no fuso da empresa e entrega
 *   `filters.period` pronto; o relatório não resolve período nem comparação. O envelope sai de `buildReportResult`.
 * - Linhas por contrato (padrão), cliente ou periodicidade, em ordem estável e paginadas (até 500).
 * - Só lê: nenhuma escrita, nenhum serviço de escrita, nenhuma segunda conexão.
 */

export const CONTRACTS_REPORT_KEY = 'contratos';
export const CONTRACTS_REPORT_TITLE = 'Contratos recorrentes';
/** Módulo de contratos no catálogo de módulos (`workspace-module-catalog.ts`): ramo sem contratos não vê o relatório (DEC-63). */
export const CONTRACTS_REPORT_MODULE = 'contracts';

const MAX_IDS = 100;
const GROUPINGS = ['contrato', 'cliente', 'periodicidade'] as const;
export type ContractsGrouping = (typeof GROUPINGS)[number];

/** Meses de cada periodicidade (mensalização da receita recorrente). */
export const MONTHS_OF_FREQUENCY: Readonly<Record<BillingFrequency, number>> = Object.freeze({
  mensal: 1, bimestral: 2, trimestral: 3, semestral: 6, anual: 12,
});

const FREQUENCY_LABEL: Readonly<Record<BillingFrequency, string>> = Object.freeze({
  mensal: 'Mensal', bimestral: 'Bimestral', trimestral: 'Trimestral', semestral: 'Semestral', anual: 'Anual',
});

/** Lista da URL: array ou texto separado por vírgula; vazio = sem filtro. */
function listOf<T extends z.ZodType>(item: T, field: string) {
  return z.preprocess(
    (value) => {
      if (value === undefined || value === null) return [];
      if (typeof value === 'string') return value.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0);
      return value;
    },
    z.array(item).max(MAX_IDS, { error: `Filtro ${field}: escolha no máximo ${MAX_IDS} itens.` }),
  );
}

/**
 * Filtros do relatório: os comuns já resolvidos pelo motor (`period`, `comparison`, `granularity`, `page`, `pageSize` —
 * `reportFiltersSchema`) + os de contratos. Campo desconhecido → recusa (400 `REPORT_QUERY_INVALID` no motor).
 */
export const contractsFiltersSchema = reportFiltersSchema({
  agruparPor: z.enum(GROUPINGS, { error: 'Agrupar por: escolha contrato, cliente ou periodicidade.' }).default('contrato'),
  clienteIds: listOf(z.uuid({ error: 'Filtro cliente: use identificadores válidos (uuid), separados por vírgula.' }), 'cliente'),
  periodicidades: listOf(z.enum(BILLING_FREQUENCIES, { error: 'Filtro periodicidade: use mensal, bimestral, trimestral, semestral ou anual.' }), 'periodicidade'),
});

/** Filtros já validados: os comuns (resolvidos pelo motor) + os do relatório de contratos. */
export type ContractsFilters = z.output<typeof contractsFiltersSchema>;

export interface ContractsReportRow {
  /** Id do contrato ou do cliente, ou a periodicidade. */
  chave: string;
  /** "Contrato nº N · Cliente", nome do cliente ou a periodicidade por extenso. */
  rotulo: string;
  contratosAtivos: number;
  receitaRecorrenteMensalCents: number;
  contratosCancelados: number;
  receitaRecorrentePerdidaCents: number;
  /** `null` quando o acesso de quem vê não revela o faturado (contas a receber). */
  faturadoCents: number | null;
}

type Totals = Omit<ContractsReportRow, 'chave' | 'rotulo'>;

const COLUMNS: readonly ReportColumn[] = Object.freeze([
  { key: 'rotulo', label: 'Contrato, cliente ou periodicidade', kind: 'texto' },
  { key: 'contratosAtivos', label: 'Contratos ativos', kind: 'inteiro', metricKey: 'contratos_ativos' },
  { key: 'receitaRecorrenteMensalCents', label: 'Receita recorrente mensal dos contratos', kind: 'centavos', metricKey: 'contratos_receita_recorrente_mensal' },
  { key: 'contratosCancelados', label: 'Contratos encerrados no período', kind: 'inteiro', metricKey: 'contratos_cancelados' },
  { key: 'receitaRecorrentePerdidaCents', label: 'Receita recorrente mensal perdida', kind: 'centavos', metricKey: 'contratos_receita_recorrente_perdida' },
  { key: 'faturadoCents', label: 'Faturado dos contratos na competência', kind: 'centavos', metricKey: 'contratos_faturado' },
] satisfies ReportColumn[]);

const METRIC_KEYS: readonly string[] = Object.freeze(COLUMNS.flatMap((column) => (column.metricKey ? [column.metricKey] : [])));

const RECONCILIATION_LABEL = 'Faturado dos contratos × títulos a receber de origem contrato';
const RECONCILIATION_SOURCE = 'Títulos a receber (fin_documents) de origem contrato, não cancelados, ligados às cobranças da competência';
const FINANCE_RESTRICTED = 'finance_receivables';

const BASE_LIMITATIONS: readonly string[] = Object.freeze([
  'Receita recorrente mensal e contratos ativos são a posição no último dia do período; encerrados, perdida e faturado são da competência (mês) do período, no fuso da empresa.',
  'Contrato anual entra mensalizado: R$ 1.000,00 por ano = R$ 83,33 por mês (100000 ÷ 12 = 8333,33 → 8333 centavos, arredondado por contrato pela NBR 5891); o mesmo vale para bimestral, trimestral e semestral.',
  'Valor vigente = itens do contrato − descontos, pelos mesmos totais da venda gerada; antes de um reajuste aplicado vale o valor de antes do reajuste.',
  'Suspensão: vale a data da última suspensão; o histórico de suspensões já retomadas não é guardado.',
  'Encerrado = contrato com data de encerramento no período, por pedido ou por atingir o fim previsto (o motivo não é guardado).',
  'Faturado: a competência vale pelo mês inteiro (o período conta todos os meses que toca); cobrança cancelada não entra. Não é dinheiro recebido.',
  'Contratos não têm unidade de negócio: o relatório soma a empresa inteira. Outras empresas do grupo ficam de fora.',
]);
const OWN_ONLY_LIMITATION = 'Parcial pelo seu acesso: só os contratos de que você é o dono ("só os seus" de contratos).';
const FINANCE_LIMITATION = 'Faturado e conferência com os títulos ocultos: exigem ver contas a receber da empresa inteira (sem "só os seus" e sem centro de custo ou conta restritos).';

/* ------------------------------------------------------------------------------------------------
 * Regras puras (exportadas para os testes)
 * ---------------------------------------------------------------------------------------------- */

function nextDate(date: BusinessDate): BusinessDate {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

/** Competência `AAAA-MM` de uma data de negócio. */
const monthOf = (date: BusinessDate): string => date.slice(0, 7);

/**
 * Valor vigente da cobrança do contrato na competência `month`: o "antes" do PRIMEIRO reajuste aplicado com competência
 * posterior ao mês; sem reajuste posterior, o valor atual dos itens (`contractAmountCents`, os mesmos totais da venda).
 */
export function contractValueAtCents(contract: ContractFact, month: string): number {
  const later = contract.adjustments.filter((adjustment) => adjustment.competence > month)
    .sort((left, right) => (left.competence < right.competence ? -1 : left.competence > right.competence ? 1 : 0))[0];
  if (later) return assertSafeCents(later.beforeCents, 'beforeCents');
  return contractAmountCents({
    items: contract.items.map((item, index) => ({
      id: `${contract.id}:${index}`, itemId: item.itemId, description: 'Item do contrato', quantity: item.quantity, unitPriceCents: item.unitPriceCents,
      discountCents: item.discountCents,
    })),
    discount: { type: contract.discount.type, value: contract.discount.value },
  });
}

/** Receita recorrente mensal do contrato na competência: valor vigente ÷ meses da periodicidade, NBR 5891 (meio-par). */
export function monthlyRecurringCents(contract: ContractFact, month: string): number {
  const months = MONTHS_OF_FREQUENCY[contract.frequency];
  if (!months) throw new Error('REPORT_CONTRACTS_FREQUENCY_INVALID');
  return Number(divideRoundHalfEven(BigInt(contractValueAtCents(contract, month)), BigInt(months)));
}

/**
 * Contrato ativo no dia `date` (fim exclusivo do dia = `endOfDay`, no fuso da empresa): começou até o dia, ativado antes
 * do fim do dia (sem carimbo, contrato antigo migrado: vale o início), sem encerramento até o dia e não suspenso nele.
 */
export function isActiveAt(contract: ContractFact, date: BusinessDate, endOfDay: Date): boolean {
  if (contract.startDate > date) return false;
  if (contract.activatedAt !== null && Date.parse(contract.activatedAt) >= endOfDay.getTime()) return false;
  if (contract.endedOn !== null && contract.endedOn <= date) return false;
  if (contract.status === 'suspenso' && (contract.suspendedAt === null || Date.parse(contract.suspendedAt) < endOfDay.getTime())) return false;
  return true;
}

/** Encerrado dentro do período (competência do encerramento). */
function endedWithin(contract: ContractFact, period: Period): boolean {
  return contract.endedOn !== null && contract.endedOn >= period.from && contract.endedOn <= period.to;
}

/** Contas a receber da empresa inteira: sem "só os seus" e sem centro de custo ou conta restritos (decisão sem registro). */
function financeVisibleFor(ctx: ReportRunContext): boolean {
  return decideAccess(ctx.actorId, ctx.access, { resource: 'finance_receivables', action: 'view', record: {} }).allowed;
}

/**
 * O usuário vê só os contratos de que é dono? Decide pelas concessões de contratos (`reportOwnOnly` do motor, achado #17
 * da TRIAGEM-W2), não por um registro vazio que reprova — o registro vazio misturava dono com escopo de conta/centro.
 */
function ownOnlyFor(ctx: ReportRunContext): boolean {
  return reportOwnOnly(ctx.access, 'contracts');
}

const sumCents = (left: number, right: number): number => assertSafeCents(left + right);

function emptyTotals(financeVisible: boolean): Totals {
  return { contratosAtivos: 0, receitaRecorrenteMensalCents: 0, contratosCancelados: 0, receitaRecorrentePerdidaCents: 0, faturadoCents: financeVisible ? 0 : null };
}

function addInto(target: Totals, part: Totals): void {
  target.contratosAtivos += part.contratosAtivos;
  target.receitaRecorrenteMensalCents = sumCents(target.receitaRecorrenteMensalCents, part.receitaRecorrenteMensalCents);
  target.contratosCancelados += part.contratosCancelados;
  target.receitaRecorrentePerdidaCents = sumCents(target.receitaRecorrentePerdidaCents, part.receitaRecorrentePerdidaCents);
  if (target.faturadoCents !== null && part.faturadoCents !== null) target.faturadoCents = sumCents(target.faturadoCents, part.faturadoCents);
}

type Group = { key: string; label: string; order: [number, string]; totals: Totals };

function groupOf(contract: ContractFact, grouping: ContractsGrouping): Omit<Group, 'totals'> {
  switch (grouping) {
    case 'contrato':
      return { key: contract.id, label: `Contrato nº ${contract.number}${contract.partyName ? ` · ${contract.partyName}` : ''}`, order: [contract.number, contract.id] };
    case 'cliente':
      return { key: contract.partyId, label: contract.partyName || 'Cliente sem nome', order: [0, contract.partyName || 'Cliente sem nome'] };
    case 'periodicidade':
      return { key: contract.frequency, label: FREQUENCY_LABEL[contract.frequency], order: [BILLING_FREQUENCIES.indexOf(contract.frequency), contract.frequency] };
  }
}

function compareGroups(left: Group, right: Group): number {
  if (left.order[0] !== right.order[0]) return left.order[0] - right.order[0];
  const byText = left.order[1].localeCompare(right.order[1], 'pt-BR');
  if (byText !== 0) return byText;
  return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
}

/* ------------------------------------------------------------------------------------------------
 * Relatório
 * ---------------------------------------------------------------------------------------------- */

export function createContractsReport(reader: ContractsReader = postgresContractsReader,
  metricLookup: MetricLookup = metricByKey): LibraryReport<ContractsFilters, ContractsReportRow> {
  return {
    key: CONTRACTS_REPORT_KEY,
    title: CONTRACTS_REPORT_TITLE,
    module: CONTRACTS_REPORT_MODULE,
    access(actorId, access) {
      return decideAccess(actorId, access, { resource: 'contracts', action: 'view' });
    },
    filters: contractsFiltersSchema,
    async run(ctx: ReportRunContext, filters: ContractsFilters): Promise<ReportResult<ContractsReportRow>> {
      // Período já resolvido pelo motor (no fuso da empresa).
      const period: Period = filters.period;
      const ownOnly = ownOnlyFor(ctx);
      const financeVisible = financeVisibleFor(ctx);
      const endOfLastDay = zonedInstant(nextDate(period.to), 0, ctx.timeZone);
      const query: ContractsReaderQuery = {
        tenantId: ctx.tenantId,
        companyId: ctx.companyId,
        from: period.from,
        to: period.to,
        end: endOfLastDay,
        fromMonth: monthOf(period.from),
        toMonth: monthOf(period.to),
        partyIds: [...filters.clienteIds],
        frequencies: [...filters.periodicidades],
        ownerId: ownOnly ? ctx.actorId : null,
      };

      const contracts = await reader.contracts(ctx.tx, query);
      const billed = new Map<string, number>();
      let ledgerCents = 0;
      if (financeVisible) {
        for (const fact of await reader.billed(ctx.tx, query)) billed.set(fact.contractId, sumCents(billed.get(fact.contractId) ?? 0, fact.cents));
        ledgerCents = await reader.ledgerBilled(ctx.tx, query);
      }

      const positionMonth = monthOf(period.to);
      const totals = emptyTotals(financeVisible);
      const groups = new Map<string, Group>();
      for (const contract of contracts) {
        const active = isActiveAt(contract, period.to, endOfLastDay);
        const ended = endedWithin(contract, period);
        const billedCents = billed.get(contract.id);
        // Contrato sem nada no período (nem ativo no último dia, nem encerrado, nem cobrança) não cria linha.
        if (!active && !ended && billedCents === undefined) continue;
        const part: Totals = {
          contratosAtivos: active ? 1 : 0,
          receitaRecorrenteMensalCents: active ? monthlyRecurringCents(contract, positionMonth) : 0,
          contratosCancelados: ended ? 1 : 0,
          receitaRecorrentePerdidaCents: ended ? monthlyRecurringCents(contract, monthOf(contract.endedOn!)) : 0,
          faturadoCents: financeVisible ? (billedCents ?? 0) : null,
        };
        addInto(totals, part);
        const identity = groupOf(contract, filters.agruparPor);
        let group = groups.get(identity.key);
        if (!group) {
          group = { ...identity, totals: emptyTotals(financeVisible) };
          groups.set(identity.key, group);
        }
        addInto(group.totals, part);
      }

      const allRows: ContractsReportRow[] = [...groups.values()].sort(compareGroups)
        .map((group) => ({ chave: group.key, rotulo: group.label, ...group.totals }));
      const offset = (filters.page - 1) * filters.pageSize;
      const rows = allRows.slice(offset, offset + filters.pageSize);

      const reconciliation: ReconciliationLine[] = totals.faturadoCents === null ? [] : [{
        label: RECONCILIATION_LABEL,
        reportCents: totals.faturadoCents,
        sourceCents: ledgerCents,
        differenceCents: assertSafeCents(totals.faturadoCents - ledgerCents),
        source: RECONCILIATION_SOURCE,
      }];

      const limitations = [...BASE_LIMITATIONS, ...(ownOnly ? [OWN_ONLY_LIMITATION] : []), ...(financeVisible ? [] : [FINANCE_LIMITATION])];

      // Comparação de períodos: o motor (`runReport` → `withComparison`); aqui o envelope sai sem ela.
      return buildReportResult(ctx, {
        reportKey: CONTRACTS_REPORT_KEY,
        title: CONTRACTS_REPORT_TITLE,
        period,
        columns: COLUMNS.map((column) => ({ ...column })),
        rows,
        page: { page: filters.page, pageSize: filters.pageSize, total: allRows.length },
        totals: { ...totals },
        reconciliation,
        metrics: [...METRIC_KEYS],
        partial: ownOnly || !financeVisible,
        restricted: financeVisible ? [] : [FINANCE_RESTRICTED],
        limitations,
      }, metricLookup);
    },
  };
}

/** O relatório de contratos da biblioteca, com o leitor do Postgres (linha da junção em `reports/library/index.ts`). */
export const contractsReport = createContractsReport();
