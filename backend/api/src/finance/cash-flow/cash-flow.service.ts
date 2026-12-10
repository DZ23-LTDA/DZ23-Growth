import { nextBankingDay } from '../../../../shared/src/banking-calendar.js';
import { FINANCE_DIRECTIONS, businessToday } from '../../../../shared/src/finance.js';
import { sumCents } from '../../../../shared/src/money.js';
import { businessTimeZoneOf } from '../../companies/business-time-zone.js';
import { InMemoryFinanceLedgerRepository } from '../ledger/in-memory-ledger.repository.js';
import { isLedgerUuid, overdueCutoff } from '../ledger/ledger.types.js';
import { InMemoryFinanceSetupRepository } from '../setup/in-memory-setup.repository.js';
import { LedgerCashFlowRepository, PostgresCashFlowRepository } from './cash-flow.repository.js';
import {
  CashFlowError,
  MAX_CASH_FLOW_ACCOUNTS,
  MAX_CASH_FLOW_DAYS,
  assertDate,
  cashFlowPeriods,
  normalizeCashFlowRange,
  normalizeVisibility,
  shiftDays,
  visibilityIsRestricted,
} from './cash-flow.types.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FinanceScope } from '../ledger/ledger.types.js';
import type { CashFlowAccount, CashFlowRepository } from './cash-flow.repository.js';
import type { BalancesResult, CashFlowInput, CashFlowReport, CashFlowRow, CashFlowVisibility, FinanceDirection } from './cash-flow.types.js';

/**
 * F3-B6: saldos e fluxo de caixa diário e mensal, previsto × realizado, lidos SÓ do razão e das parcelas.
 *
 * - Saldo da conta = saldo inicial + Σ das linhas `caixa` da conta até a data (inclusive).
 * - Realizado = Σ das linhas `caixa` no período (entrada pela direção do título; transferência entre contas
 *   do relatório se anula no total e aparece quando se filtra uma conta).
 * - Previsto = Σ do aberto (`valor − pago`) das parcelas `aberta`/`parcial` pelo vencimento ajustado ao
 *   próximo dia útil (calendário bancário da A2). Vencida antes de hoje (mesmo corte da lista de títulos,
 *   `overdueCutoff`) vai para `overdue`, nunca para o passado; o saldo projetado soma só o previsto de hoje
 *   em diante (inclusive o que cai entre hoje e o início do relatório).
 * - `ledgerCheck`: Σ simples das linhas de caixa visíveis do período (consulta à parte) contra Σ(entradas −
 *   saídas) das linhas do relatório → `differenceCents` sempre 0; qualquer outro valor é defeito.
 * - Visibilidade (falha fechada): conta fora do escopo, centro de custo restrito, "só os seus" ou direção
 *   sem visão somam só o visível e devolvem `partial: true`. "Hoje" é o dia de São Paulo.
 */
export interface CashFlowServiceDeps<Tx> {
  repository: CashFlowRepository<Tx>;
  now?: () => Date;
}

type Netting = { inCents: number; outCents: number };

const ZERO: Netting = { inCents: 0, outCents: 0 };
const lower = (value: string) => value.toLowerCase();
const byNameThenId = (left: CashFlowAccount, right: CashFlowAccount) =>
  (left.name < right.name ? -1 : left.name > right.name ? 1 : 0) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);

export class CashFlowService<Tx = unknown> {
  constructor(private readonly deps: CashFlowServiceDeps<Tx>) {}

  /** F3-FUSO: "hoje" da empresa (fuso dela), na transação da consulta. */
  private async today(tx: Tx, scope: FinanceScope): Promise<string> {
    return businessToday(this.deps.now?.() ?? new Date(), await businessTimeZoneOf(this.deps.repository, tx, scope));
  }

  /** Visibilidade conferida, as contas visíveis da empresa e se algo ficou de fora. */
  private async view(tx: Tx, scope: FinanceScope, raw: CashFlowVisibility) {
    const visibility = normalizeVisibility(raw);
    if (!FINANCE_DIRECTIONS.some((direction) => visibility.directions[direction])) throw new CashFlowError('CASH_FLOW_NOTHING_VISIBLE');
    const all = [...await this.deps.repository.listAccounts(tx, scope)].map((account) => ({ ...account, id: lower(account.id) })).sort(byNameThenId);
    const allowed = visibility.bankAccountIds;
    const accounts = allowed === 'all' ? all : all.filter((account) => allowed.includes(account.id));
    const partial = accounts.length < all.length || visibilityIsRestricted(visibility);
    return { visibility, accounts, partial };
  }

  async balances(tx: Tx, scope: FinanceScope, visibility: CashFlowVisibility, input: { date: string }): Promise<BalancesResult> {
    const date = assertDate(input?.date, 'Data');
    const view = await this.view(tx, scope, visibility);
    const cash = new Map((await this.deps.repository.cashByAccount(tx, scope, view.visibility, { accountIds: view.accounts.map((account) => account.id), until: date }))
      .map((row) => [lower(row.bankAccountId), row]));
    const accounts = view.accounts.flatMap((account) => {
      const movement = cash.get(account.id);
      // F3-FIX3: antes da abertura a conta não existia — saldo 0 (o saldo inicial vale a partir da data de
      // abertura; lançamento antes dela é recusado desde a B4, então não há movimento a somar).
      const openingCents = date >= account.openingDate ? account.openingBalanceCents : 0;
      const balanceCents = sumCents([openingCents, movement?.cents ?? 0]);
      // Conta desativada só aparece se ainda tem saldo na data (senão o total não fecharia).
      if (!account.active && balanceCents === 0) return [];
      return [{ bankAccountId: account.id, name: account.name, kind: account.kind, balanceCents, asOf: date, lastEntryAt: movement?.lastEntryDate ?? null }];
    });
    return { accounts, totalCents: sumCents(accounts.map((account) => account.balanceCents)), partial: view.partial };
  }

  async cashFlow(tx: Tx, scope: FinanceScope, visibility: CashFlowVisibility, input: CashFlowInput): Promise<CashFlowReport> {
    const range = normalizeCashFlowRange(input);
    const periods = cashFlowPeriods(range, input.granularity);
    const view = await this.view(tx, scope, visibility);
    const requested = this.requestedAccounts(input.bankAccountIds, view.accounts);
    const accounts = requested ?? view.accounts;
    const accountIds = accounts.map((account) => account.id);
    const repository = this.deps.repository;

    // Saldo de abertura: saldo inicial das contas JÁ ABERTAS antes do início + caixa visível antes do início.
    // F3-FIX5 (o mesmo da FIX3 em `balances`): antes da data de abertura a conta não existia; o saldo inicial de
    // conta aberta DENTRO do período entra na abertura do período (dia/mês) da data de abertura; depois do fim, não entra.
    const dayBefore = shiftDays(range.from, -1);
    const before = await repository.cashByAccount(tx, scope, view.visibility, { accountIds, until: dayBefore });
    const openingCents = sumCents([...accounts.filter((account) => dayBefore >= account.openingDate).map((account) => account.openingBalanceCents),
      ...before.map((row) => row.cents)]);
    const openedIn = new Map<string, number>();
    for (const account of accounts) {
      if (account.openingDate <= dayBefore || account.openingDate > range.to) continue;
      const period = periods.find((item) => account.openingDate >= item.start && account.openingDate <= item.end);
      if (period) openedIn.set(period.label, sumCents([openedIn.get(period.label) ?? 0, account.openingBalanceCents]));
    }

    const realized = new Map((await repository.realizedByPeriod(tx, scope, view.visibility, { accountIds, from: range.from, to: range.to, granularity: input.granularity }))
      .map((row) => [row.period, row]));
    const ledgerCashCents = await repository.cashTotal(tx, scope, view.visibility, { accountIds, from: range.from, to: range.to });

    // Previsto: pelo vencimento ajustado; vencida antes de hoje → overdue.
    const today = await this.today(tx, scope);
    const cutoff = overdueCutoff(today);
    const open = await repository.openByDueDate(tx, scope, view.visibility, {
      dueTo: range.to > cutoff ? range.to : cutoff,
      accountFilter: requested === null ? null : accountIds,
    });
    const overdue = { ...ZERO };
    const plannedBefore = { ...ZERO };
    const planned = new Map<string, Netting>();
    const bump = (target: Netting, direction: FinanceDirection, cents: number) => {
      if (direction === 'receber') target.inCents = sumCents([target.inCents, cents]);
      else target.outCents = sumCents([target.outCents, cents]);
    };
    for (const row of open) {
      if (row.dueDate <= cutoff) {
        bump(overdue, row.direction, row.openCents);
        continue;
      }
      const payable = nextBankingDay(row.dueDate);
      if (payable > range.to) continue;
      if (payable < range.from) {
        bump(plannedBefore, row.direction, row.openCents);
        continue;
      }
      const period = periods.find((item) => payable >= item.start && payable <= item.end);
      if (!period) continue;
      const target = planned.get(period.label) ?? { ...ZERO };
      bump(target, row.direction, row.openCents);
      planned.set(period.label, target);
    }

    const rows: CashFlowRow[] = [];
    let opening = openingCents;
    let projectedDelta = sumCents([plannedBefore.inCents, -plannedBefore.outCents]);
    for (const period of periods) {
      opening = sumCents([opening, openedIn.get(period.label) ?? 0]);
      const done = realized.get(period.label) ?? { inCents: 0, outCents: 0 };
      const next = planned.get(period.label) ?? ZERO;
      const closingRealizedCents = sumCents([opening, done.inCents, -done.outCents]);
      projectedDelta = sumCents([projectedDelta, next.inCents, -next.outCents]);
      rows.push({
        period: period.label,
        openingCents: opening,
        realizedInCents: done.inCents,
        realizedOutCents: done.outCents,
        plannedInCents: next.inCents,
        plannedOutCents: next.outCents,
        closingRealizedCents,
        closingProjectedCents: sumCents([closingRealizedCents, projectedDelta]),
      });
      opening = closingRealizedCents;
    }
    const reportedCash = sumCents(rows.flatMap((row) => [row.realizedInCents, -row.realizedOutCents]));
    return {
      granularity: input.granularity,
      from: range.from,
      to: range.to,
      rows,
      overdue,
      partial: view.partial,
      ledgerCheck: { ledgerCashCents, differenceCents: sumCents([ledgerCashCents, -reportedCash]) },
    };
  }

  /** Contas pedidas no filtro: todas visíveis (fora do escopo ou de outra empresa → 404). */
  /**
   * F3-FIX11 (FIX10 §6.2): extrato do razão da conta — as linhas de caixa visíveis no período, em ordem, com o saldo
   * corrido que BATE com `balances` (mesma visibilidade: o fechamento = saldo da conta em `to`). Saldo de abertura = saldo
   * no dia anterior a `from`; conta aberta DENTRO do período: o saldo inicial vem em `accountOpening` e entra no corrido
   * (antes da abertura não há linha: a B4 recusa). Conta fora do escopo/de outra empresa → 404 CASH_FLOW_ACCOUNT_NOT_FOUND.
   */
  async accountLedger(tx: Tx, scope: FinanceScope, raw: CashFlowVisibility, input: { accountId: string; from: string; to: string; page: number; pageSize: number }) {
    const from = assertDate(input?.from, 'Início');
    const to = assertDate(input?.to, 'Fim');
    if (from > to) throw new CashFlowError('CASH_FLOW_INVALID', 'Período inválido: o início tem de ser antes do fim.');
    const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
    if (days > MAX_CASH_FLOW_DAYS) throw new CashFlowError('CASH_FLOW_RANGE_TOO_LARGE');
    const view = await this.view(tx, scope, raw);
    const account = isLedgerUuid(input.accountId) ? view.accounts.find((item) => item.id === lower(input.accountId)) : undefined;
    if (!account) throw new CashFlowError('CASH_FLOW_ACCOUNT_NOT_FOUND');
    const dayBefore = shiftDays(from, -1);
    const [before] = await this.deps.repository.cashByAccount(tx, scope, view.visibility, { accountIds: [account.id], until: dayBefore });
    const openingBalanceCents = sumCents([dayBefore >= account.openingDate ? account.openingBalanceCents : 0, before?.cents ?? 0]);
    const accountOpening = account.openingDate >= from && account.openingDate <= to ? { on: account.openingDate, amountCents: account.openingBalanceCents } : null;
    const base = sumCents([openingBalanceCents, accountOpening?.amountCents ?? 0]);
    const page = await this.deps.repository.accountLedger(tx, scope, view.visibility, { accountId: account.id, from, to, page: input.page, pageSize: input.pageSize });
    return {
      account: { id: account.id, name: account.name, kind: account.kind, active: account.active },
      from, to, openingBalanceCents, accountOpening,
      items: page.items.map(({ periodRunningCents, ...line }) => ({ ...line, runningBalanceCents: sumCents([base, periodRunningCents]) })),
      total: page.total, page: input.page, pageSize: input.pageSize,
      periodCents: page.periodCents, closingBalanceCents: sumCents([base, page.periodCents]),
      partial: visibilityIsRestricted(view.visibility),
    };
  }

  private requestedAccounts(ids: readonly string[] | undefined, visible: readonly CashFlowAccount[]): CashFlowAccount[] | null {
    if (ids === undefined) return null;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_CASH_FLOW_ACCOUNTS) {
      throw new CashFlowError('CASH_FLOW_INVALID', `Contas: escolha de 1 a ${MAX_CASH_FLOW_ACCOUNTS}.`);
    }
    const wanted = [...new Set(ids.map((id) => (typeof id === 'string' ? lower(id) : '')))];
    const byId = new Map(visible.map((account) => [account.id, account]));
    const picked = wanted.map((id) => (isLedgerUuid(id) ? byId.get(id) : undefined));
    if (picked.some((account) => account === undefined)) throw new CashFlowError('CASH_FLOW_ACCOUNT_NOT_FOUND');
    return picked as CashFlowAccount[];
  }
}

/* ------------------------------------------------------------------------------------------------
 * Armazenamento (Postgres ou memória)
 * ---------------------------------------------------------------------------------------------- */

export interface CashFlowBackend<Tx = unknown> {
  readonly repository: CashFlowRepository<Tx>;
  transaction<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Relógio ("hoje" no fuso da empresa); padrão: agora. */
  readonly now?: () => Date;
}

/** Postgres: agregação no SQL, como `dz23_app` no escopo da empresa (RLS). */
export function postgresCashFlowBackend(database: DatabaseService): CashFlowBackend<DatabaseTransaction> {
  return {
    repository: new PostgresCashFlowRepository(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
  };
}

export type InMemoryCashFlowBackend = CashFlowBackend<unknown> & {
  readonly memory: { setup: InMemoryFinanceSetupRepository; ledger: InMemoryFinanceLedgerRepository };
};

/** Memória (app de teste): cadastros e razão em memória, lidos linha a linha. */
export function inMemoryCashFlowBackend(options: { now?: () => Date; setup?: InMemoryFinanceSetupRepository; ledger?: InMemoryFinanceLedgerRepository } = {}): InMemoryCashFlowBackend {
  const setup = options.setup ?? new InMemoryFinanceSetupRepository(options.now ? { now: options.now } : {});
  const ledger = options.ledger ?? new InMemoryFinanceLedgerRepository({ setup, ...(options.now ? { now: options.now } : {}) });
  return {
    repository: new LedgerCashFlowRepository({ ledger, setup }),
    transaction: async (_scope, work) => work(undefined),
    ...(options.now ? { now: options.now } : {}),
    memory: { setup, ledger },
  };
}
