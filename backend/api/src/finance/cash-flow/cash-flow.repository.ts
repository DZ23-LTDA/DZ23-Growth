import { sql } from 'drizzle-orm';

import { FINANCE_DIRECTIONS } from '../../../../shared/src/finance.js';
import { businessTimeZoneOf, readCompanyTimeZone } from '../../companies/business-time-zone.js';
import { sumCents } from '../../../../shared/src/money.js';
import { isLedgerUuid } from '../ledger/ledger.types.js';
import { MAX_TITLES_PAGE_SIZE } from '../ledger/ledger.types.js';
import { cashFlowPeriods, safeCents, visibilityIsRestricted } from './cash-flow.types.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceLedgerRepository } from '../ledger/ledger.repository.js';
import type { DocumentAggregate, FinanceScope, LedgerEntryRow } from '../ledger/ledger.types.js';
import type { FinanceSetupRepository } from '../setup/setup.repository.js';
import type { BankAccountKind, CashFlowGranularity, CashFlowVisibility, FinanceDirection } from './cash-flow.types.js';

/**
 * F3-B6: leituras do fluxo de caixa. Duas implementações com o MESMO resultado (teste de integração
 * compara as duas no Postgres):
 *  - `PostgresCashFlowRepository`: agregação no SQL (soma por conta, por dia/mês com `generate_series`,
 *    aberto das parcelas por vencimento) — usada pela API;
 *  - `LedgerCashFlowRepository`: lê o razão linha a linha pelos repositórios da B1/B2 (memória do app de
 *    teste e conferência independente).
 * Roda na transação de quem chama, já no escopo da empresa (`withTenantScope`); toda consulta filtra pela
 * empresa e o RLS confere de novo. Só a base `caixa` do razão entra no saldo e no realizado.
 *
 * Classificação do realizado (entrada × saída) — a mesma nas duas:
 *  - linha de título: pela direção do título (a receber → entrada, a pagar → saída), com o sinal do razão
 *    (estorno, desconto e juros/multa somam na mesma direção);
 *  - linha de transferência: líquido por transferência e dia nas contas do relatório (as duas pernas
 *    dentro → anula; só uma → entrada ou saída);
 *  - outra linha sem título: pelo sinal.
 */
export type CashFlowAccount = {
  id: string;
  name: string;
  kind: BankAccountKind;
  openingBalanceCents: number;
  openingDate: string;
  active: boolean;
};

export type AccountCash = { bankAccountId: string; cents: number; lastEntryDate: string | null };
export type PeriodCash = { period: string; inCents: number; outCents: number };
export type OpenByDueDate = { dueDate: string; direction: FinanceDirection; openCents: number };

/** F3-FIX11: linha do extrato do razão da conta (base caixa), com o saldo corrido DENTRO do período (começa em 0). */
export type AccountLedgerLine = {
  entryId: string;
  on: string;
  amountCents: number;
  kind: string;
  description: string;
  documentId: string | null;
  installmentId: string | null;
  settlementId: string | null;
  transferId: string | null;
  createdAt: string;
  periodRunningCents: number;
};
export type AccountLedgerPage = { items: AccountLedgerLine[]; total: number; periodCents: number };

export interface CashFlowRepository<Tx = DatabaseTransaction> {
  /** F3-FUSO: fuso de negócio da empresa (o "hoje" do previsto/vencido); opcional — sem ele, America/Sao_Paulo. */
  businessTimeZone?(tx: Tx, scope: FinanceScope): Promise<string>;
  /** Todas as contas da empresa (ativas e inativas), por nome. */
  listAccounts(tx: Tx, scope: FinanceScope): Promise<CashFlowAccount[]>;
  /** Σ das linhas de caixa visíveis por conta até a data (inclusive); só contas com linha. */
  cashByAccount(tx: Tx, scope: FinanceScope, visibility: CashFlowVisibility, input: { accountIds: readonly string[]; until: string }): Promise<AccountCash[]>;
  /** Entradas e saídas realizadas por período (todos os períodos do intervalo, mesmo sem movimento). */
  realizedByPeriod(tx: Tx, scope: FinanceScope, visibility: CashFlowVisibility,
    input: { accountIds: readonly string[]; from: string; to: string; granularity: CashFlowGranularity }): Promise<PeriodCash[]>;
  /** Conferência: Σ simples das linhas de caixa visíveis no intervalo (consulta independente). */
  cashTotal(tx: Tx, scope: FinanceScope, visibility: CashFlowVisibility, input: { accountIds: readonly string[]; from: string; to: string }): Promise<number>;
  /**
   * Aberto (`valor − pago`) das parcelas `aberta`/`parcial` visíveis com vencimento até `dueTo`, por
   * vencimento (bruto) e direção. `accountFilter`: só parcelas com essa conta esperada.
   */
  openByDueDate(tx: Tx, scope: FinanceScope, visibility: CashFlowVisibility, input: { dueTo: string; accountFilter: readonly string[] | null }): Promise<OpenByDueDate[]>;
  /**
   * F3-FIX11: linhas de caixa VISÍVEIS da conta no período (mesma regra do saldo), em ordem (data, gravação, id), com o
   * corrido do período calculado sobre TODAS as linhas do período antes de paginar (a página 2 continua a 1).
   */
  accountLedger(tx: Tx, scope: FinanceScope, visibility: CashFlowVisibility,
    input: { accountId: string; from: string; to: string; page: number; pageSize: number }): Promise<AccountLedgerPage>;
}

const lower = (value: string) => value.toLowerCase();
const uuidArray = (ids: readonly string[]) => `{${ids.filter(isLedgerUuid).map(lower).join(',')}}`;

/* ------------------------------------------------------------------------------------------------
 * Postgres (agregação no SQL)
 * ---------------------------------------------------------------------------------------------- */

/** Direções visíveis com o dono de cada uma: `(d.direction = 'receber' AND <dono>) OR (...)`. */
function directionCondition(visibility: CashFlowVisibility, ownerColumn: SQL): SQL {
  const parts: SQL[] = [];
  for (const direction of FINANCE_DIRECTIONS) {
    const entry = visibility.directions[direction];
    if (!entry) continue;
    parts.push(entry.ownerId === undefined
      ? sql`d.direction = ${direction}`
      : sql`(d.direction = ${direction} AND ${ownerColumn} = ${entry.ownerId})`);
  }
  return parts.length === 0 ? sql`FALSE` : sql`(${sql.join(parts, sql` OR `)})`;
}

/** Centro restrito: TODO o rateio do título em centros visíveis (sem centro = fora). */
function costCenterCondition(visibility: CashFlowVisibility): SQL {
  if (visibility.costCenterIds === 'all') return sql`TRUE`;
  return sql`NOT EXISTS (SELECT 1 FROM public.fin_allocations AS a
    WHERE a.tenant_id = d.tenant_id AND a.company_id = d.company_id AND a.document_id = d.id
      AND (a.cost_center_id IS NULL OR NOT (a.cost_center_id = ANY (${uuidArray(visibility.costCenterIds)}::uuid[]))))`;
}

/** Linhas de caixa visíveis (aliases `e`, `d` e `i`) nas contas pedidas. */
function entryConditions(scope: FinanceScope, visibility: CashFlowVisibility, accountIds: readonly string[]): SQL {
  const otherLine = visibilityIsRestricted({ ...visibility, costCenterIds: 'all' })
    ? sql`FALSE`
    : visibility.costCenterIds === 'all' ? sql`TRUE` : sql`e.cost_center_id = ANY (${uuidArray(visibility.costCenterIds)}::uuid[])`;
  return sql`e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.basis = 'caixa'
    AND e.bank_account_id = ANY (${uuidArray(accountIds)}::uuid[])
    AND (
      (e.document_id IS NOT NULL AND ${directionCondition(visibility, sql`COALESCE(i.owner_id, d.owner_id)`)} AND ${costCenterCondition(visibility)})
      OR (e.document_id IS NULL AND e.transfer_id IS NOT NULL)
      OR (e.document_id IS NULL AND e.transfer_id IS NULL AND ${otherLine})
    )`;
}

const ENTRY_FROM = sql`public.fin_ledger_entries AS e
  LEFT JOIN public.fin_documents AS d ON d.tenant_id = e.tenant_id AND d.company_id = e.company_id AND d.id = e.document_id
  LEFT JOIN public.fin_installments AS i ON i.tenant_id = e.tenant_id AND i.company_id = e.company_id AND i.id = e.installment_id`;

export class PostgresCashFlowRepository implements CashFlowRepository<DatabaseTransaction> {
  businessTimeZone(tx: DatabaseTransaction, scope: FinanceScope): Promise<string> {
    return readCompanyTimeZone(tx, scope);
  }

  async listAccounts(tx: DatabaseTransaction, scope: FinanceScope): Promise<CashFlowAccount[]> {
    const rows = (await tx.execute(sql`
      SELECT account.id::text AS id, account.name, account.kind, account.opening_balance_cents::text AS opening, account.opening_date::text AS opening_date, account.active
        FROM public.fin_bank_accounts AS account
       WHERE account.tenant_id = ${scope.tenantId} AND account.company_id = ${scope.companyId}
       ORDER BY account.name, account.id
    `)).rows as Array<{ id: string; name: string; kind: BankAccountKind; opening: string; opening_date: string; active: boolean }>;
    return rows.map((row) => ({ id: row.id, name: row.name, kind: row.kind, openingBalanceCents: safeCents(row.opening), openingDate: row.opening_date, active: row.active }));
  }

  async cashByAccount(tx: DatabaseTransaction, scope: FinanceScope, visibility: CashFlowVisibility, input: { accountIds: readonly string[]; until: string }): Promise<AccountCash[]> {
    if (input.accountIds.length === 0) return [];
    const rows = (await tx.execute(sql`
      SELECT e.bank_account_id::text AS account_id, COALESCE(pg_catalog.sum(e.amount_cents), 0)::text AS cents, pg_catalog.max(e.entry_date)::text AS last_date
        FROM ${ENTRY_FROM}
       WHERE ${entryConditions(scope, visibility, input.accountIds)} AND e.entry_date <= ${input.until}::date
       GROUP BY e.bank_account_id
       ORDER BY 1
    `)).rows as Array<{ account_id: string; cents: string; last_date: string | null }>;
    return rows.map((row) => ({ bankAccountId: row.account_id, cents: safeCents(row.cents), lastEntryDate: row.last_date }));
  }

  async realizedByPeriod(tx: DatabaseTransaction, scope: FinanceScope, visibility: CashFlowVisibility,
    input: { accountIds: readonly string[]; from: string; to: string; granularity: CashFlowGranularity }): Promise<PeriodCash[]> {
    const step = input.granularity === 'dia' ? '1 day' : '1 month';
    const format = input.granularity === 'dia' ? 'YYYY-MM-DD' : 'YYYY-MM';
    const rows = (await tx.execute(sql`
      WITH visible AS (
        SELECT e.entry_date, e.amount_cents, e.transfer_id, d.direction
          FROM ${ENTRY_FROM}
         WHERE ${entryConditions(scope, visibility, input.accountIds)} AND e.entry_date BETWEEN ${input.from}::date AND ${input.to}::date
      ), daily AS (
        SELECT v.entry_date AS day,
               pg_catalog.sum(CASE WHEN v.direction = 'receber' THEN v.amount_cents
                                   WHEN v.direction IS NULL AND v.amount_cents > 0 THEN v.amount_cents ELSE 0 END) AS in_cents,
               pg_catalog.sum(CASE WHEN v.direction = 'pagar' THEN -v.amount_cents
                                   WHEN v.direction IS NULL AND v.amount_cents < 0 THEN -v.amount_cents ELSE 0 END) AS out_cents
          FROM visible AS v
         WHERE v.transfer_id IS NULL
         GROUP BY v.entry_date
        UNION ALL
        SELECT t.day, GREATEST(t.net, 0), GREATEST(-t.net, 0)
          FROM (SELECT v.entry_date AS day, v.transfer_id, pg_catalog.sum(v.amount_cents) AS net
                  FROM visible AS v WHERE v.transfer_id IS NOT NULL GROUP BY v.entry_date, v.transfer_id) AS t
      )
      SELECT pg_catalog.to_char(p.start, ${format}) AS period,
             COALESCE(pg_catalog.sum(daily.in_cents), 0)::text AS in_cents,
             COALESCE(pg_catalog.sum(daily.out_cents), 0)::text AS out_cents
        FROM pg_catalog.generate_series(${input.from}::date::timestamp, ${input.to}::date::timestamp, ${step}::interval) AS p(start)
        LEFT JOIN daily ON daily.day >= p.start::date AND daily.day < (p.start + ${step}::interval)::date
       GROUP BY p.start
       ORDER BY p.start
    `)).rows as Array<{ period: string; in_cents: string; out_cents: string }>;
    return rows.map((row) => ({ period: row.period, inCents: safeCents(row.in_cents), outCents: safeCents(row.out_cents) }));
  }

  async cashTotal(tx: DatabaseTransaction, scope: FinanceScope, visibility: CashFlowVisibility, input: { accountIds: readonly string[]; from: string; to: string }): Promise<number> {
    if (input.accountIds.length === 0) return 0;
    const [row] = (await tx.execute(sql`
      SELECT COALESCE(pg_catalog.sum(e.amount_cents), 0)::text AS cents
        FROM ${ENTRY_FROM}
       WHERE ${entryConditions(scope, visibility, input.accountIds)} AND e.entry_date BETWEEN ${input.from}::date AND ${input.to}::date
    `)).rows as Array<{ cents: string }>;
    return safeCents(row?.cents);
  }

  async accountLedger(tx: DatabaseTransaction, scope: FinanceScope, visibility: CashFlowVisibility,
    input: { accountId: string; from: string; to: string; page: number; pageSize: number }): Promise<AccountLedgerPage> {
    if (!isLedgerUuid(input.accountId)) return { items: [], total: 0, periodCents: 0 };
    const where = sql`${entryConditions(scope, visibility, [input.accountId])} AND e.entry_date BETWEEN ${input.from}::date AND ${input.to}::date`;
    const [summary] = (await tx.execute(sql`
      SELECT pg_catalog.count(*)::text AS total, COALESCE(pg_catalog.sum(e.amount_cents), 0)::text AS cents FROM ${ENTRY_FROM} WHERE ${where}
    `)).rows as Array<{ total: string; cents: string }>;
    const rows = (await tx.execute(sql`
      WITH ordered AS (
        SELECT e.id::text AS id, e.entry_date::text AS on_date, e.amount_cents::text AS cents, e.source_kind, e.description, e.document_id::text AS document_id,
               e.installment_id::text AS installment_id, e.settlement_id::text AS settlement_id, e.transfer_id::text AS transfer_id, e.created_at,
               pg_catalog.sum(e.amount_cents) OVER (ORDER BY e.entry_date, e.created_at, e.id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)::text AS running
          FROM ${ENTRY_FROM}
         WHERE ${where}
      )
      SELECT * FROM ordered ORDER BY on_date, created_at, id LIMIT ${input.pageSize} OFFSET ${(input.page - 1) * input.pageSize}
    `)).rows as Array<{ id: string; on_date: string; cents: string; source_kind: string; description: string; document_id: string | null; installment_id: string | null;
      settlement_id: string | null; transfer_id: string | null; created_at: Date | string; running: string }>;
    return {
      total: Number(summary?.total ?? 0),
      periodCents: safeCents(summary?.cents),
      items: rows.map((row) => ({ entryId: row.id, on: row.on_date, amountCents: safeCents(row.cents), kind: row.source_kind, description: row.description,
        documentId: row.document_id, installmentId: row.installment_id, settlementId: row.settlement_id, transferId: row.transfer_id,
        createdAt: (row.created_at instanceof Date ? row.created_at : new Date(row.created_at)).toISOString(), periodRunningCents: safeCents(row.running) })),
    };
  }

  async openByDueDate(tx: DatabaseTransaction, scope: FinanceScope, visibility: CashFlowVisibility,
    input: { dueTo: string; accountFilter: readonly string[] | null }): Promise<OpenByDueDate[]> {
    const conditions: SQL[] = [
      sql`i.tenant_id = ${scope.tenantId}`, sql`i.company_id = ${scope.companyId}`, sql`i.status IN ('aberta', 'parcial')`,
      sql`i.due_date <= ${input.dueTo}::date`, directionCondition(visibility, sql`i.owner_id`), costCenterCondition(visibility),
    ];
    if (visibility.bankAccountIds !== 'all') {
      conditions.push(sql`(i.expected_bank_account_id IS NULL OR i.expected_bank_account_id = ANY (${uuidArray(visibility.bankAccountIds)}::uuid[]))`);
    }
    if (input.accountFilter !== null) conditions.push(sql`i.expected_bank_account_id = ANY (${uuidArray(input.accountFilter)}::uuid[])`);
    const rows = (await tx.execute(sql`
      SELECT i.due_date::text AS due_date, d.direction, pg_catalog.sum(i.amount_cents - i.paid_cents)::text AS open_cents
        FROM public.fin_installments AS i
        JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
       WHERE ${sql.join(conditions, sql` AND `)}
       GROUP BY i.due_date, d.direction
      HAVING pg_catalog.sum(i.amount_cents - i.paid_cents) <> 0
       ORDER BY 1, 2
    `)).rows as Array<{ due_date: string; direction: FinanceDirection; open_cents: string }>;
    return rows.map((row) => ({ dueDate: row.due_date, direction: row.direction, openCents: safeCents(row.open_cents) }));
  }
}

/* ------------------------------------------------------------------------------------------------
 * Leitura genérica do razão (memória e conferência)
 * ---------------------------------------------------------------------------------------------- */

type VisibleEntry = { entryDate: string; amountCents: number; transferId: string | null; direction: FinanceDirection | null; bankAccountId: string; entry: LedgerEntryRow };

/**
 * Sobre os repositórios da B1/B2 (qualquer armazenamento): lê todas as linhas do razão da empresa e os
 * títulos delas e aplica as MESMAS regras do SQL em TypeScript. Para o app de teste e para conferir a
 * agregação do Postgres; não é para volume de produção.
 */
export class LedgerCashFlowRepository<Tx> implements CashFlowRepository<Tx> {
  constructor(private readonly deps: { ledger: FinanceLedgerRepository<Tx>; setup: FinanceSetupRepository<Tx> }) {}

  businessTimeZone(tx: Tx, scope: FinanceScope): Promise<string> {
    return businessTimeZoneOf(this.deps.setup, tx, scope);
  }

  async listAccounts(tx: Tx, scope: FinanceScope): Promise<CashFlowAccount[]> {
    const accounts = await this.deps.setup.listBankAccounts(tx, scope);
    return accounts.map((account) => ({ id: lower(account.id), name: account.name, kind: account.kind, openingBalanceCents: account.openingBalanceCents,
      openingDate: account.openingDate, active: account.active }))
      .sort((left, right) => compareText(left.name, right.name) || compareText(left.id, right.id));
  }

  async cashByAccount(tx: Tx, scope: FinanceScope, visibility: CashFlowVisibility, input: { accountIds: readonly string[]; until: string }): Promise<AccountCash[]> {
    const entries = (await this.visibleEntries(tx, scope, visibility, input.accountIds)).filter((entry) => entry.entryDate <= input.until);
    const byAccount = new Map<string, VisibleEntry[]>();
    for (const entry of entries) byAccount.set(entry.bankAccountId, [...(byAccount.get(entry.bankAccountId) ?? []), entry]);
    return [...byAccount.entries()].sort(([left], [right]) => compareText(left, right)).map(([bankAccountId, rows]) => ({
      bankAccountId,
      cents: sumCents(rows.map((row) => row.amountCents)),
      lastEntryDate: rows.map((row) => row.entryDate).sort().at(-1) ?? null,
    }));
  }

  async realizedByPeriod(tx: Tx, scope: FinanceScope, visibility: CashFlowVisibility,
    input: { accountIds: readonly string[]; from: string; to: string; granularity: CashFlowGranularity }): Promise<PeriodCash[]> {
    const entries = (await this.visibleEntries(tx, scope, visibility, input.accountIds))
      .filter((entry) => entry.entryDate >= input.from && entry.entryDate <= input.to);
    const daily = new Map<string, { inCents: number; outCents: number }>();
    const add = (day: string, inCents: number, outCents: number) => {
      const current = daily.get(day) ?? { inCents: 0, outCents: 0 };
      daily.set(day, { inCents: sumCents([current.inCents, inCents]), outCents: sumCents([current.outCents, outCents]) });
    };
    const transfers = new Map<string, number>();
    for (const entry of entries) {
      if (entry.transferId !== null) {
        const key = `${entry.entryDate}|${entry.transferId}`;
        transfers.set(key, sumCents([transfers.get(key) ?? 0, entry.amountCents]));
      } else if (entry.direction === 'receber') add(entry.entryDate, entry.amountCents, 0);
      else if (entry.direction === 'pagar') add(entry.entryDate, 0, -entry.amountCents);
      else if (entry.amountCents > 0) add(entry.entryDate, entry.amountCents, 0);
      else add(entry.entryDate, 0, -entry.amountCents);
    }
    for (const [key, net] of transfers) add(key.slice(0, 10), Math.max(net, 0), Math.max(-net, 0));
    return cashFlowPeriods({ from: input.from, to: input.to }, input.granularity).map((period) => {
      const days = [...daily.entries()].filter(([day]) => day >= period.start && day <= period.end).map(([, value]) => value);
      return { period: period.label, inCents: sumCents(days.map((day) => day.inCents)), outCents: sumCents(days.map((day) => day.outCents)) };
    });
  }

  async cashTotal(tx: Tx, scope: FinanceScope, visibility: CashFlowVisibility, input: { accountIds: readonly string[]; from: string; to: string }): Promise<number> {
    const entries = await this.visibleEntries(tx, scope, visibility, input.accountIds);
    return sumCents(entries.filter((entry) => entry.entryDate >= input.from && entry.entryDate <= input.to).map((entry) => entry.amountCents));
  }

  async openByDueDate(tx: Tx, scope: FinanceScope, visibility: CashFlowVisibility,
    input: { dueTo: string; accountFilter: readonly string[] | null }): Promise<OpenByDueDate[]> {
    const sums = new Map<string, number>();
    const filter = input.accountFilter === null ? null : new Set(input.accountFilter.map(lower));
    for (const direction of FINANCE_DIRECTIONS) {
      const entry = visibility.directions[direction];
      if (!entry) continue;
      const titleVisibility = { ...(entry.ownerId === undefined ? {} : { ownerId: entry.ownerId }), costCenterIds: visibility.costCenterIds, bankAccountIds: visibility.bankAccountIds };
      for (let page = 1; ; page += 1) {
        const list = await this.deps.ledger.listTitles(tx, scope, { direction, dueTo: input.dueTo, page, pageSize: MAX_TITLES_PAGE_SIZE }, titleVisibility);
        for (const title of list.items) {
          if (title.status !== 'aberta' && title.status !== 'parcial') continue;
          if (filter !== null && (title.expectedBankAccountId === null || !filter.has(lower(title.expectedBankAccountId)))) continue;
          const open = title.amountCents - title.paidCents;
          const key = `${title.dueDate}|${direction}`;
          sums.set(key, sumCents([sums.get(key) ?? 0, open]));
        }
        if (page * MAX_TITLES_PAGE_SIZE >= list.total) break;
      }
    }
    return [...sums.entries()].filter(([, cents]) => cents !== 0).sort(([left], [right]) => compareText(left, right))
      .map(([key, openCents]) => ({ dueDate: key.slice(0, 10), direction: key.slice(11) as FinanceDirection, openCents }));
  }

  async accountLedger(tx: Tx, scope: FinanceScope, visibility: CashFlowVisibility,
    input: { accountId: string; from: string; to: string; page: number; pageSize: number }): Promise<AccountLedgerPage> {
    if (!isLedgerUuid(input.accountId)) return { items: [], total: 0, periodCents: 0 };
    const rows = (await this.visibleEntries(tx, scope, visibility, [input.accountId]))
      .filter((row) => row.entryDate >= input.from && row.entryDate <= input.to)
      .sort((left, right) => compareText(left.entryDate, right.entryDate) || compareText(left.entry.createdAt, right.entry.createdAt)
        || compareText(left.entry.id.toLowerCase(), right.entry.id.toLowerCase()));
    let running = 0;
    const lines: AccountLedgerLine[] = rows.map(({ entry }) => {
      running = sumCents([running, entry.amountCents]);
      return { entryId: lower(entry.id), on: entry.entryDate, amountCents: entry.amountCents, kind: entry.sourceKind, description: entry.description,
        documentId: entry.documentId === null ? null : lower(entry.documentId), installmentId: entry.installmentId === null ? null : lower(entry.installmentId),
        settlementId: entry.settlementId === null ? null : lower(entry.settlementId), transferId: entry.transferId === null ? null : lower(entry.transferId),
        createdAt: entry.createdAt, periodRunningCents: running };
    });
    return { total: lines.length, periodCents: running, items: lines.slice((input.page - 1) * input.pageSize, input.page * input.pageSize) };
  }

  /** Linhas de caixa visíveis nas contas pedidas, com a direção do título (regras iguais às do SQL). */
  private async visibleEntries(tx: Tx, scope: FinanceScope, visibility: CashFlowVisibility, accountIds: readonly string[]): Promise<VisibleEntry[]> {
    const accounts = new Set(accountIds.map(lower));
    if (accounts.size === 0) return [];
    const centers = visibility.costCenterIds === 'all' ? 'all' : new Set(visibility.costCenterIds.map(lower));
    const otherVisible = !visibilityIsRestricted({ ...visibility, costCenterIds: 'all' });
    const documents = new Map<string, DocumentAggregate | null>();
    const entries: LedgerEntryRow[] = (await this.deps.ledger.listEntries(tx, scope, {}))
      .filter((entry) => entry.basis === 'caixa' && entry.bankAccountId !== null && accounts.has(lower(entry.bankAccountId)));
    const visible: VisibleEntry[] = [];
    for (const entry of entries) {
      const base = { entryDate: entry.entryDate, amountCents: entry.amountCents, bankAccountId: lower(entry.bankAccountId!), entry };
      if (entry.documentId === null) {
        if (entry.transferId !== null) visible.push({ ...base, transferId: lower(entry.transferId), direction: null });
        else if (otherVisible && (centers === 'all' || (entry.costCenterId !== null && centers.has(lower(entry.costCenterId))))) {
          visible.push({ ...base, transferId: null, direction: null });
        }
        continue;
      }
      const id = lower(entry.documentId);
      if (!documents.has(id)) documents.set(id, await this.deps.ledger.findDocument(tx, scope, id));
      const aggregate = documents.get(id);
      if (!aggregate) continue;
      const direction = aggregate.document.direction;
      const rule = visibility.directions[direction];
      if (!rule) continue;
      if (rule.ownerId !== undefined) {
        const installment = entry.installmentId === null ? undefined : aggregate.installments.find((row) => lower(row.id) === lower(entry.installmentId!));
        if ((installment?.ownerId ?? aggregate.document.ownerId) !== rule.ownerId) continue;
      }
      if (centers !== 'all' && aggregate.allocations.some((row) => row.costCenterId === null || !centers.has(lower(row.costCenterId)))) continue;
      visible.push({ ...base, transferId: null, direction });
    }
    return visible;
  }
}

/** Ordem de texto igual à do Postgres com collation "C" para ids; nomes comparados como o banco. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
