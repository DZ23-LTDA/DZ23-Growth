import { sql } from 'drizzle-orm';

import { FINANCE_DIRECTIONS, businessToday } from '../../../shared/src/finance.js';
import { sumCents } from '../../../shared/src/money.js';
import { businessTimeZoneOf } from '../companies/business-time-zone.js';
import { isPostgresFinanceReadBackend } from '../finance/finance-read-backend.js';
import { MAX_TITLES_PAGE_SIZE, isLedgerUuid } from '../finance/ledger/ledger.types.js';
import { titleVisibilities } from '../finance/ledger/title-visibility.js';
import { zonedDate } from './dashboard-commercial.source.js';

import type { SQL } from 'drizzle-orm';
import type { EffectiveAccess } from '../access-control/access.types.js';
import type { BusinessTimeZoneSource } from '../companies/business-time-zone.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { FinanceReadBackend } from '../finance/finance-read-backend.js';
import type { FinanceLedgerRepository } from '../finance/ledger/ledger.repository.js';
import type { DocumentAggregate, FinanceDirection, FinanceScope, SettlementRow, TitleVisibility } from '../finance/ledger/ledger.types.js';
import type { DashboardFinanceLoadInput, DashboardFinanceLoader, DashboardFinanceSnapshot } from './dashboard.types.js';

/**
 * F3-C4: o financeiro do Início lido do RAZÃO, com a visibilidade da API de títulos (B5):
 *
 * - "recebido" e "pago" = Σ das linhas de CAIXA (`fin_ledger_entries`, base `caixa`) dos títulos da
 *   direção no período (baixa − estorno; multa e juros entram), pela data do lançamento;
 * - recebimentos = baixas (`fin_settlements`, `baixa`) de títulos a receber no período que não foram
 *   estornadas até o fim dele, menos as de antes do período estornadas nele (no dia do estorno, como o dinheiro);
 * - "a receber", "a pagar", vencidas e previsto = aberto (`valor − pago`) das parcelas `aberta`/`parcial`
 *   (`fin_installments`), pela lista de títulos (mesmo corte de vencida e mesmo "hoje" de São Paulo).
 *
 * Visibilidade (falha fechada, a mesma de `titleVisibilities`): direção sem `view` não entra (soma 0);
 * "só os seus" = só as parcelas do ator; centro restrito = só título com TODO o rateio no escopo; conta
 * restrita = linha de caixa e baixa só em conta do escopo, parcela com conta esperada fora some.
 * Nada de `workspace_records`.
 */
export type DashboardFinanceVisibility = Readonly<Record<FinanceDirection, TitleVisibility | null>>;

/** O que o perfil vê dos títulos para o painel (a regra da B5); `null` nas duas direções = sem acesso ao dataset. */
export function dashboardFinanceVisibility(actorId: string, access: EffectiveAccess): DashboardFinanceVisibility {
  return titleVisibilities(actorId, access);
}

export function hasDashboardFinanceAccess(visibility: DashboardFinanceVisibility): boolean {
  return FINANCE_DIRECTIONS.some((direction) => visibility[direction] !== null);
}

export type SettledDay = { day: string; cents: number; settlements: number };

/** Movimento realizado dos títulos de uma direção, por dia (só o visível). */
export interface DashboardSettledReader<Tx> {
  settledByDay(tx: Tx, scope: FinanceScope, direction: FinanceDirection, view: TitleVisibility, range: { from: string; to: string }): Promise<SettledDay[]>;
}

const lower = (value: string) => value.toLowerCase();
const uuidArray = (ids: readonly string[]) => `{${ids.filter(isLedgerUuid).map(lower).join(',')}}`;

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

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

export class PostgresDashboardSettled implements DashboardSettledReader<DatabaseTransaction> {
  /** Só o dinheiro por dia (razão, base caixa). F6-FIX-PERF: o resumo da empresa não usa a contagem de baixas e lê só esta parte. */
  async cashByDay(tx: DatabaseTransaction, scope: FinanceScope, direction: FinanceDirection, view: TitleVisibility,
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

  async settledByDay(tx: DatabaseTransaction, scope: FinanceScope, direction: FinanceDirection, view: TitleVisibility,
    range: { from: string; to: string }): Promise<SettledDay[]> {
    const cash = await this.cashByDay(tx, scope, direction, view, range);
    const counts = (await tx.execute(sql`
      SELECT moved.day::text AS day, pg_catalog.sum(moved.sign)::text AS settlements
        FROM public.fin_settlements AS s
        LEFT JOIN public.fin_settlements AS r ON r.tenant_id = s.tenant_id AND r.company_id = s.company_id AND r.reversal_of = s.id
        CROSS JOIN LATERAL (SELECT CASE WHEN s.paid_on >= ${range.from}::date THEN s.paid_on ELSE r.paid_on END AS day,
                                   CASE WHEN s.paid_on >= ${range.from}::date THEN 1 ELSE -1 END AS sign) AS moved
        JOIN public.fin_installments AS i ON i.tenant_id = s.tenant_id AND i.company_id = s.company_id AND i.id = s.installment_id
        JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
       WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.kind = 'baixa'
         AND moved.day BETWEEN ${range.from}::date AND ${range.to}::date AND d.direction = ${direction}
         AND (moved.sign < 0 OR r.id IS NULL OR r.paid_on > ${range.to}::date)
         AND ${ownerCondition(sql`i.owner_id`, view)} AND ${accountCondition(sql`s.bank_account_id`, view)} AND ${costCenterCondition(view)}
       GROUP BY moved.day
    `)).rows as Array<{ day: string; settlements: string }>;
    return mergeDays(cash.map((row) => ({ ...row, settlements: 0 })),
      counts.map((row) => ({ day: row.day, cents: 0, settlements: safeInteger(row.settlements) })));
  }
}

/* ------------------------------------------------------------------------------------------------
 * Leitura genérica do razão (memória do app de teste): as MESMAS regras em TypeScript
 * ---------------------------------------------------------------------------------------------- */

export class LedgerDashboardSettled<Tx> implements DashboardSettledReader<Tx> {
  constructor(private readonly ledger: FinanceLedgerRepository<Tx>) {}

  async settledByDay(tx: Tx, scope: FinanceScope, direction: FinanceDirection, view: TitleVisibility,
    range: { from: string; to: string }): Promise<SettledDay[]> {
    const documents = new Map<string, DocumentAggregate | null>();
    const documentOf = async (id: string) => {
      const key = lower(id);
      if (!documents.has(key)) documents.set(key, await this.ledger.findDocument(tx, scope, key));
      return documents.get(key) ?? null;
    };
    const centers = view.costCenterIds === 'all' ? 'all' : new Set(view.costCenterIds.map(lower));
    const accounts = view.bankAccountIds === 'all' ? 'all' : new Set(view.bankAccountIds.map(lower));
    const centersOk = (aggregate: DocumentAggregate) => centers === 'all'
      || aggregate.allocations.every((row) => row.costCenterId !== null && centers.has(lower(row.costCenterId)));
    const accountOk = (id: string | null) => accounts === 'all' || (id !== null && accounts.has(lower(id)));
    const ownerOf = (aggregate: DocumentAggregate, installmentId: string | null) =>
      (installmentId === null ? undefined : aggregate.installments.find((row) => lower(row.id) === lower(installmentId))?.ownerId) ?? aggregate.document.ownerId;

    const everything = await this.ledger.listEntries(tx, scope, {});
    const entries = everything.filter((entry) => entry.basis === 'caixa' && entry.documentId !== null && entry.entryDate >= range.from && entry.entryDate <= range.to);
    const cash: SettledDay[] = [];
    const settlementIds = new Set<string>();
    for (const entry of entries) {
      const aggregate = await documentOf(entry.documentId!);
      if (!aggregate || aggregate.document.direction !== direction || !centersOk(aggregate) || !accountOk(entry.bankAccountId)) continue;
      if (view.ownerId !== undefined && ownerOf(aggregate, entry.installmentId) !== view.ownerId) continue;
      cash.push({ day: entry.entryDate, cents: entry.amountCents, settlements: 0 });
    }
    // Baixas: as do período (pela data da baixa), pelas linhas de qualquer data (a baixa sempre lança caixa).
    for (const entry of everything) if (entry.settlementId !== null) settlementIds.add(lower(entry.settlementId));
    const settlements: SettlementRow[] = [];
    for (const id of settlementIds) {
      const row = await this.ledger.findSettlement(tx, scope, id);
      if (row) settlements.push(row);
    }
    const reversedOn = new Map(settlements.filter((row) => row.kind === 'estorno' && row.reversalOf).map((row) => [lower(row.reversalOf!), row.paidOn]));
    const counted: SettledDay[] = [];
    for (const row of settlements) {
      const undone = reversedOn.get(lower(row.id));
      const earlier = row.paidOn < range.from;
      const day = earlier ? undone : row.paidOn;
      if (row.kind !== 'baixa' || day === undefined || day < range.from || day > range.to || !accountOk(row.bankAccountId)) continue;
      if (!earlier && undone !== undefined && undone <= range.to) continue;
      const installment = (await this.ledger.lockInstallments(tx, scope, [row.installmentId]))[0];
      if (!installment) continue;
      const aggregate = await documentOf(installment.documentId);
      if (!aggregate || aggregate.document.direction !== direction || !centersOk(aggregate)) continue;
      if (view.ownerId !== undefined && installment.ownerId !== view.ownerId) continue;
      counted.push({ day, cents: 0, settlements: earlier ? -1 : 1 });
    }
    return mergeDays(cash, counted);
  }
}

function mergeDays(...lists: SettledDay[][]): SettledDay[] {
  const byDay = new Map<string, SettledDay>();
  for (const row of lists.flat()) {
    const current = byDay.get(row.day) ?? { day: row.day, cents: 0, settlements: 0 };
    byDay.set(row.day, { day: row.day, cents: sumCents([current.cents, row.cents]), settlements: current.settlements + row.settlements });
  }
  return [...byDay.values()].sort((left, right) => (left.day < right.day ? -1 : left.day > right.day ? 1 : 0));
}

function safeInteger(value: string | number | null | undefined): number {
  const parsed = Number(value ?? 0);
  if (!Number.isSafeInteger(parsed)) throw new Error('DASHBOARD_FINANCE_CENTS_OUT_OF_RANGE');
  return parsed;
}

/* ------------------------------------------------------------------------------------------------
 * Fonte do painel
 * ---------------------------------------------------------------------------------------------- */

/** Teto de parcelas vencidas listadas na atenção (o total vem à parte). */
export const DASHBOARD_OVERDUE_LIMIT = MAX_TITLES_PAGE_SIZE;

export type DashboardFinanceSource = {
  load(input: DashboardFinanceLoadInput & { visibility: DashboardFinanceVisibility }): Promise<DashboardFinanceSnapshot>;
};

/**
 * Fonte do financeiro do painel sobre um razão (Postgres ou memória). O leitor do realizado é o SQL
 * quando o razão é o do Postgres; senão, a leitura genérica (memória).
 */
export function createDashboardFinanceSource<Tx>(options: {
  backend: FinanceReadBackend<Tx>;
  settled?: DashboardSettledReader<Tx>;
  now?: () => Date;
}): DashboardFinanceSource {
  const backend = options.backend;
  const settled: DashboardSettledReader<Tx> = options.settled
    ?? (isPostgresFinanceReadBackend(backend as FinanceReadBackend<unknown>)
      ? new PostgresDashboardSettled() as unknown as DashboardSettledReader<Tx>
      : new LedgerDashboardSettled<Tx>(backend.ledger));
  return {
    async load(input) {
      const scope = { tenantId: input.tenantId, companyId: input.companyId };
      const period = { from: zonedDate(input.from, input.timezone), to: zonedDate(input.to, input.timezone) };
      const previous = { from: zonedDate(input.previousFrom, input.timezone), to: zonedDate(input.previousTo, input.timezone) };
      return backend.transaction(scope, async (tx) => {
        // F4-H5 (F3 B1): o "hoje" da previsão do Início é o da EMPRESA (`companies.timezone`, lido na transação), não o de
        // São Paulo nem o fuso do navegador que pede o painel.
        const today = businessToday(options.now?.() ?? new Date(), await businessTimeZoneOf(backend.ledger as BusinessTimeZoneSource<Tx>, tx, scope));
        const forecast = { from: period.from > today ? period.from : today, to: period.to };
        const snapshot: DashboardFinanceSnapshot = {
          titleCount: 0, receivedCents: 0, previousReceivedCents: 0, receiptsCount: 0, paidCents: 0, monthly: [],
          receivablesOpenCents: 0, receivableOverdueCents: 0, receivableForecastCents: 0, payablesOpenCents: 0, payableForecastCents: 0,
          overdueReceivables: [], overdueReceivablesTotal: 0,
        };
        const months = new Map<string, { inCents: number; outCents: number }>();
        for (const direction of FINANCE_DIRECTIONS) {
          const view = input.visibility[direction];
          if (!view) continue;
          const sign = direction === 'receber' ? 1 : -1;
          const days = await settled.settledByDay(tx, scope, direction, view, period);
          const realized = sumCents(days.map((day) => day.cents)) * sign;
          for (const day of days) {
            const month = months.get(day.day.slice(0, 7)) ?? { inCents: 0, outCents: 0 };
            if (direction === 'receber') month.inCents = sumCents([month.inCents, day.cents]);
            else month.outCents = sumCents([month.outCents, -day.cents]);
            months.set(day.day.slice(0, 7), month);
          }
          const all = await backend.ledger.listTitles(tx, scope, { direction, today, page: 1, pageSize: 1 }, view);
          const ahead = forecast.from <= forecast.to
            ? (await backend.ledger.listTitles(tx, scope, { direction, today, dueFrom: forecast.from, dueTo: forecast.to, page: 1, pageSize: 1 }, view)).sums.openCents
            : 0;
          snapshot.titleCount += all.total;
          if (direction === 'receber') {
            snapshot.receivedCents = realized;
            snapshot.receiptsCount = days.reduce((total, day) => total + day.settlements, 0);
            snapshot.previousReceivedCents = sumCents((await settled.settledByDay(tx, scope, direction, view, previous)).map((day) => day.cents));
            snapshot.receivablesOpenCents = all.sums.openCents;
            snapshot.receivableOverdueCents = all.sums.overdueCents;
            snapshot.receivableForecastCents = ahead;
            const overdue = await backend.ledger.listTitles(tx, scope, { direction, status: 'vencida', today, page: 1, pageSize: DASHBOARD_OVERDUE_LIMIT }, view);
            snapshot.overdueReceivablesTotal = overdue.total;
            snapshot.overdueReceivables = overdue.items.map((row) => ({
              installmentId: row.installmentId,
              title: (row.partyName ?? row.description).slice(0, 200),
              dueDate: row.dueDate,
              openCents: row.openCents,
              ownerId: row.ownerId,
            }));
          } else {
            snapshot.paidCents = realized;
            snapshot.payablesOpenCents = all.sums.openCents;
            snapshot.payableForecastCents = ahead;
          }
        }
        snapshot.monthly = [...months.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
          .map(([month, value]) => ({ period: month, ...value }));
        return snapshot;
      });
    },
  };
}

/** Liga a fonte à visibilidade de um perfil (o que a rota usa por requisição). */
export function dashboardFinanceLoader(source: DashboardFinanceSource, visibility: () => Promise<DashboardFinanceVisibility>): DashboardFinanceLoader {
  return {
    async load(input) {
      const view = await visibility();
      if (!hasDashboardFinanceAccess(view)) throw Object.assign(new Error('Sem acesso ao financeiro.'), { code: 'PERMISSION_DENIED' });
      return source.load({ ...input, visibility: view });
    },
  };
}
