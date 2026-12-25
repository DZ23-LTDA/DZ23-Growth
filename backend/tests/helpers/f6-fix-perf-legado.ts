import { sql } from 'drizzle-orm';

import { isLedgerUuid } from '../../api/src/finance/ledger/ledger.types.js';
import { titleViewsCondition } from '../../api/src/reports/indicators/period-titles.sql.js';
import { nextBankingDay } from '../../shared/src/banking-calendar.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../api/src/database/connection/client.js';
import type { FinanceDirection, FinanceScope, TitleVisibility } from '../../api/src/finance/ledger/ledger.types.js';
import type { PeriodTitlesScope, TitleViews } from '../../api/src/reports/indicators/period-titles.sql.js';
import type { OperationalRawQuery, OperationalRawTotals } from '../../api/src/reports/reconciliation/operational-raw.reader.js';

/*
 * F6-FIX-PERF: as consultas do financeiro do resumo como eram em b29549bae, copiadas sem mudar nada. Servem só de gabarito: o teste
 * de equivalência compara, número por número, o que elas dão com o que as consultas novas dão. O produto não usa este arquivo.
 */

type Row = Record<string, unknown>;

async function rows(tx: DatabaseTransaction, query: SQL): Promise<Row[]> {
  return (await tx.execute(query)).rows as Row[];
}
const one = async (tx: DatabaseTransaction, query: SQL): Promise<Row> => (await rows(tx, query))[0] ?? {};

function big(value: unknown): bigint {
  if (!/^-?\d+$/u.test(String(value))) throw new Error('REPORTS_RECONCILIATION_NUMBER_INVALID');
  return BigInt(String(value));
}
function safe(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) throw new Error('REPORTS_RECONCILIATION_NUMBER_INVALID');
  return Number(value);
}
const int = (value: unknown): number => safe(big(value));
/** Soma `amount` das linhas que passam no filtro. */
const sumOf = (list: readonly Row[], amount: string, keep: (row: Row) => boolean = () => true): number =>
  safe(list.reduce((total, row) => (keep(row) ? total + big(row[amount]) : total), 0n));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const uuids = (ids: readonly string[]): SQL => sql`${`{${ids.filter((id) => UUID.test(id)).join(',')}}`}::uuid[]`;
const mine = (alias: string, query: OperationalRawQuery): SQL => {
  const t = sql.raw(alias);
  return sql`${t}.tenant_id = ${query.tenantId} AND ${t}.company_id = ${query.companyId}`;
};
const ownedBy = (column: string, ownerId: string | null | undefined): SQL => (ownerId === null || ownerId === undefined ? sql`TRUE` : sql`COALESCE(${sql.raw(column)} = ${ownerId}, FALSE)`);
/** O dia do relógio da empresa em que o instante caiu, dentro do período. */
const onLocalDay = (column: string, query: OperationalRawQuery): SQL =>
  sql`COALESCE((${sql.raw(column)} AT TIME ZONE ${query.timeZone})::date BETWEEN ${query.from}::date AND ${query.to}::date, FALSE)`;

/** Título (`d`) com o rateio inteiro nos centros visíveis; sem rateio nenhum = visível. */
const centersSeen = (view: TitleVisibility): SQL => (view.costCenterIds === 'all' ? sql`TRUE`
  : sql`COALESCE((SELECT pg_catalog.bool_and(COALESCE(a.cost_center_id = ANY (${uuids(view.costCenterIds)}), FALSE)) FROM public.fin_allocations AS a
      WHERE a.document_id = d.id AND a.tenant_id = d.tenant_id AND a.company_id = d.company_id), TRUE)`);
/** Parcela (`i`) sem conta esperada, ou com ela no escopo. */
const accountSeen = (view: TitleVisibility): SQL => (view.bankAccountIds === 'all' ? sql`TRUE`
  : sql`CASE WHEN i.expected_bank_account_id IS NULL THEN TRUE ELSE i.expected_bank_account_id = ANY (${uuids(view.bankAccountIds)}) END`);
const TITLES = sql`public.fin_documents AS d JOIN public.fin_installments AS i ON i.document_id = d.id AND i.tenant_id = d.tenant_id AND i.company_id = d.company_id`;

/** Dinheiro que entrou: baixas menos estornos com conta bancária (baixa sem conta só abate a parcela, não é dinheiro). */
async function received(tx: DatabaseTransaction, query: OperationalRawQuery, view: TitleVisibility): Promise<number> {
  const row = await one(tx, sql`
    SELECT COALESCE(SUM(CASE s.kind WHEN 'estorno' THEN -s.total_cents ELSE s.total_cents END), 0)::text AS cents
      FROM ${TITLES} JOIN public.fin_settlements AS s ON s.installment_id = i.id AND s.tenant_id = i.tenant_id AND s.company_id = i.company_id
     WHERE ${mine('d', query)} AND d.direction = 'receber' AND s.bank_account_id IS NOT NULL AND s.paid_on BETWEEN ${query.from}::date AND ${query.to}::date
       AND ${view.bankAccountIds === 'all' ? sql`TRUE` : sql`s.bank_account_id = ANY (${uuids(view.bankAccountIds)})`} AND ${ownedBy('i.owner_id', view.ownerId)} AND ${centersSeen(view)}`);
  return int(row.cents);
}

/** A receber por vencimento: valor da parcela menos as baixas que valem. O corte de vencida (dia útil bancário) é feito aqui. */
async function receivable(tx: DatabaseTransaction, query: OperationalRawQuery, view: TitleVisibility): Promise<{ open: number; overdue: number }> {
  const days = await rows(tx, sql`
    SELECT i.due_date::text AS dia, SUM(i.amount_cents - COALESCE(b.pago, 0))::text AS cents
      FROM ${TITLES}
      LEFT JOIN (SELECT s.installment_id, SUM(CASE s.kind WHEN 'estorno' THEN -s.principal_cents ELSE s.principal_cents END) AS pago
                   FROM public.fin_settlements AS s WHERE ${mine('s', query)} GROUP BY s.installment_id) AS b ON b.installment_id = i.id
     WHERE ${mine('d', query)} AND d.direction = 'receber' AND i.status IN ('aberta', 'parcial') AND ${ownedBy('i.owner_id', view.ownerId)}
       AND ${centersSeen(view)} AND ${accountSeen(view)}
     GROUP BY i.due_date`);
  return { open: sumOf(days, 'cents'), overdue: sumOf(days, 'cents', (row) => nextBankingDay(String(row.dia)) < query.today) };
}

/** Parcelas do período: a paga conta no dia da última baixa que vale; a não paga, no dia em que o título nasceu. */
async function periodTitles(tx: DatabaseTransaction, query: OperationalRawQuery): Promise<number> {
  let total = 0;
  for (const direction of ['receber', 'pagar'] as const) {
    const view = query.titles[direction];
    if (view === null) continue;
    const row = await one(tx, sql`
        WITH pagas AS (
          SELECT s.installment_id, MAX(s.paid_on) AS dia FROM public.fin_settlements AS s
            LEFT JOIN public.fin_settlements AS desfeita ON desfeita.reversal_of = s.id AND desfeita.tenant_id = s.tenant_id AND desfeita.company_id = s.company_id
           WHERE ${mine('s', query)} AND s.kind = 'baixa' AND desfeita.id IS NULL GROUP BY s.installment_id
        )
        SELECT ((SELECT COUNT(*) FROM ${TITLES} JOIN pagas ON pagas.installment_id = i.id
                  WHERE ${mine('d', query)} AND d.direction = ${direction} AND i.status = 'paga' AND pagas.dia BETWEEN ${query.from}::date AND ${query.to}::date
                    AND ${ownedBy('i.owner_id', view.ownerId)} AND ${centersSeen(view)} AND ${accountSeen(view)})
              + (SELECT COUNT(*) FROM ${TITLES}
                  WHERE ${mine('d', query)} AND d.direction = ${direction} AND i.status <> 'paga' AND ${onLocalDay('d.created_at', query)}
                    AND ${ownedBy('i.owner_id', view.ownerId)} AND ${centersSeen(view)} AND ${accountSeen(view)}))::text AS n`);
    total += int(row.n);
  }
  return total;
}

export async function legacyRawFinance(tx: DatabaseTransaction, query: OperationalRawQuery): Promise<OperationalRawTotals> {
  const invoices = await periodTitles(tx, query);
  const view = query.titles.receber;
  if (view === null) return { operacional_recebido: null, operacional_contas_a_receber_em_aberto: null, operacional_contas_a_receber_vencidas: null, operacional_faturas_periodo: invoices };
  const cash = await received(tx, query, view);
  const due = await receivable(tx, query, view);
  return { operacional_recebido: cash, operacional_contas_a_receber_em_aberto: due.open, operacional_contas_a_receber_vencidas: due.overdue, operacional_faturas_periodo: invoices };
}

/** As parcelas do período como a contagem do resumo e a lista exportada as liam. */
export function legacyPeriodTitlesFromWhere(scope: PeriodTitlesScope, views: TitleViews): SQL {
  return sql`FROM public.fin_installments AS i
    JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
    LEFT JOIN (
      SELECT s.installment_id, pg_catalog.max(s.paid_on) AS paid_on FROM public.fin_settlements AS s
       WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.kind = 'baixa'
         AND NOT EXISTS (SELECT 1 FROM public.fin_settlements AS r
                          WHERE r.tenant_id = s.tenant_id AND r.company_id = s.company_id AND r.kind = 'estorno' AND r.reversal_of = s.id)
       GROUP BY s.installment_id
    ) AS pago ON pago.installment_id = i.id AND i.status = 'paga'
    WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND ${titleViewsCondition(views)}
      AND CASE WHEN i.status = 'paga' THEN pago.paid_on BETWEEN ${scope.period.from}::date AND ${scope.period.to}::date
               ELSE d.created_at >= ((${scope.period.from}::date)::timestamp AT TIME ZONE ${scope.timeZone})
                AND d.created_at < ((${scope.period.to}::date + 1)::timestamp AT TIME ZONE ${scope.timeZone}) END`;
}

/*
 * F6-FIX-REV3: o recebido como o resumo o lia em b29549bae: a consulta de caixa de `PostgresDashboardSettled.settledByDay`, com as
 * condições dela. Fica copiada aqui porque hoje `settledByDay` chama `cashByDay`, a mesma função do resumo novo.
 */
const lower = (value: string) => value.toLowerCase();
const uuidArray = (ids: readonly string[]) => `{${ids.filter(isLedgerUuid).map(lower).join(',')}}`;

/** Centro restrito: TODO o rateio do título em centros visíveis (sem centro = fora). Alias `d`. */
function costCenterCondition(view: TitleVisibility): SQL {
  if (view.costCenterIds === 'all') return sql`TRUE`;
  return sql`NOT EXISTS (SELECT 1 FROM public.fin_allocations AS a
    WHERE a.tenant_id = d.tenant_id AND a.company_id = d.company_id AND a.document_id = d.id
      AND (a.cost_center_id IS NULL OR NOT (a.cost_center_id = ANY (${uuidArray(view.costCenterIds)}::uuid[]))))`;
}
function accountCondition(column: SQL, view: TitleVisibility): SQL {
  return view.bankAccountIds === 'all' ? sql`TRUE` : sql`${column} = ANY (${uuidArray(view.bankAccountIds)}::uuid[])`;
}
function ownerCondition(column: SQL, view: TitleVisibility): SQL {
  return view.ownerId === undefined ? sql`TRUE` : sql`${column} = ${view.ownerId}`;
}
function safeInteger(value: string | number | null | undefined): number {
  const parsed = Number(value ?? 0);
  if (!Number.isSafeInteger(parsed)) throw new Error('DASHBOARD_FINANCE_CENTS_OUT_OF_RANGE');
  return parsed;
}

export async function legacyCashByDay(tx: DatabaseTransaction, scope: FinanceScope, direction: FinanceDirection, view: TitleVisibility,
  range: { from: string; to: string }): Promise<Array<{ day: string; cents: number }>> {
  const cash = (await tx.execute(sql`
      SELECT e.entry_date::text AS day, pg_catalog.sum(e.amount_cents)::text AS cents
        FROM public.fin_ledger_entries AS e
        JOIN public.fin_documents AS d ON d.tenant_id = e.tenant_id AND d.company_id = e.company_id AND d.id = e.document_id
        LEFT JOIN public.fin_installments AS i ON i.tenant_id = e.tenant_id AND i.company_id = e.company_id AND i.id = e.installment_id
       WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.basis = 'caixa'
         AND e.entry_date BETWEEN ${range.from}::date AND ${range.to}::date AND d.direction = ${direction}
         AND ${ownerCondition(sql`COALESCE(i.owner_id, d.owner_id)`, view)} AND ${accountCondition(sql`e.bank_account_id`, view)} AND ${costCenterCondition(view)}
       GROUP BY e.entry_date
    `)).rows as Array<{ day: string; cents: string }>;
  return cash.map((row) => ({ day: row.day, cents: safeInteger(row.cents) }));
}
