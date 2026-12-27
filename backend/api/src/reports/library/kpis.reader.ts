import { sql } from 'drizzle-orm';

import { overdueThrough } from './overdue-rule.js';

import type { BusinessDate } from '../../../../shared/src/report-period.js';
import type { DatabaseTransaction } from '../../database/connection/client.js';

/*
 * F6-C6 (REQ-F6-008, REQ-F6-034): leitor do financeiro para os indicadores — inadimplência, PMR e PMP. SÓ LÊ, e só no `tx`
 * recebido (a transação READ ONLY REPEATABLE READ do motor: uma conexão por execução; `f5-sem-segunda-conexao.test.ts`
 * varre `reports/`). Somas em `bigint` no próprio banco, devolvidas como texto e convertidas para inteiro seguro; nenhum
 * dinheiro passa por ponto flutuante.
 *
 * Tabelas: `fin_documents` (direção, situação, competência = emissão do título), `fin_installments` (vencimento, valor,
 * situação) e `fin_settlements` (baixas e estornos, só-inserção). As regras de soma (o que é "aberto vencido", o que é "baixa
 * do período") estão escritas no catálogo (`catalog/metrics/indicadores.metrics.ts`) e são as mesmas aqui:
 *   - baixa válida = `kind = 'baixa'` SEM estorno (`reversal_of` apontando para ela) até o fim do período ou até o dia da posição;
 *   - R27 DIN-1: o estorno, no período, de uma baixa de ANTES dele entra negativo, com os dias dela. O mês fechado não muda; a diferença entra
 *     no mês do estorno, como no dinheiro. A média com valores negativos é a `netWeightedAverageDays`;
 *   - PMR e PMP: só a baixa com dinheiro, isto é, com conta (R-F6-84 b). Devolução e retenção quitam sem conta (o banco garante:
 *     `fin_settlements_cash_account_check`) e ficam fora da média e da conferência; na inadimplência elas quitam normalmente;
 *   - parcela fora: cancelada ou renegociada; título cancelado fora (situação de hoje);
 *   - dias = data do pagamento − competência do título (inteiro do Postgres). Dia negativo (baixa antes da emissão,
 *     adiantamento) NÃO vai para a média: a média recusa dias negativos (FIX-F6-W1); vem à parte.
 * O acesso (quem vê os títulos da empresa inteira) é decidido no relatório ANTES de chamar este leitor.
 */

export type KpisDirection = 'receber' | 'pagar';

export interface KpisReceivablesQuery {
  tenantId: string;
  companyId: string;
  from: BusinessDate;
  to: BusinessDate;
  /** Dia da posição: o fim do período, ou hoje se o período ainda não acabou. O que já venceu nele: `overdueThrough`. */
  positionDate: BusinessDate;
}

export interface KpisReceivablesFacts {
  /** Σ valor das parcelas a receber com vencimento no período (sem canceladas e renegociadas). */
  dueCents: number;
  /** Σ do que ainda estava em aberto no dia da posição, das parcelas acima já vencidas nele. */
  overdueOpenCents: number;
}

export interface KpisSettlementsQuery {
  tenantId: string;
  companyId: string;
  from: BusinessDate;
  to: BusinessDate;
  direction: KpisDirection;
}

export interface KpisSettlementsFacts {
  /** Baixas válidas do período agrupadas pelos dias entre a emissão e o pagamento (dias ≥ 0), em ordem de dias. */
  byDays: Array<{ days: number; valueCents: number }>;
  /** Baixas válidas do período pagas ANTES da emissão do título (adiantamento): fora da média. */
  advanceCents: number;
  advanceCount: number;
  /** Baixas de antes do período estornadas nele (já descontadas dos valores acima). */
  earlierReversals?: number;
  /** Σ direta do principal das baixas válidas com dinheiro do período (conferência: = Σ byDays + adiantamentos). */
  totalCents: number;
}

export interface KpisReader {
  receivables(tx: DatabaseTransaction, query: KpisReceivablesQuery): Promise<KpisReceivablesFacts>;
  settlements(tx: DatabaseTransaction, query: KpisSettlementsQuery): Promise<KpisSettlementsFacts>;
  /** FIX-PERF-2: as duas direções lidas de uma vez, só para quem vê as duas; dá o mesmo que `settlements` de cada uma. Sem ela, uma de cada vez. */
  bothSettlements?(tx: DatabaseTransaction, query: Omit<KpisSettlementsQuery, 'direction'>): Promise<Record<KpisDirection, KpisSettlementsFacts>>;
}

const DATE_TEXT = /^\d{4}-\d{2}-\d{2}$/u;

function assertDate(value: string, field: string): void {
  if (!DATE_TEXT.test(value)) throw new Error(`REPORT_KPIS_DATE_INVALID:${field}`);
}

/** bigint do Postgres (texto) → inteiro seguro; nunca `Number` de `numeric` de dinheiro. */
function safeInt(value: unknown, label: string): number {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/u.test(value)) {
    const big = BigInt(value);
    if (big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= BigInt(Number.MIN_SAFE_INTEGER)) return Number(big);
  }
  throw new Error(`REPORT_KPIS_INTEGER_OUT_OF_RANGE:${label}`);
}

const rowsOf = (result: { rows: unknown[] }) => result.rows as Array<Record<string, unknown>>;

/** A baixa `s` não tem estorno até o dia `until`. */
function notReversed(until: BusinessDate) {
  return sql`NOT EXISTS (SELECT 1 FROM public.fin_settlements AS r
    WHERE r.tenant_id = s.tenant_id AND r.company_id = s.company_id AND r.kind = 'estorno' AND r.reversal_of = s.id AND r.paid_on <= ${until}::date)`;
}

/** Duas leituras: por dias (a base da média) e a soma direta, que confere a primeira. */
async function readSettlements(tx: DatabaseTransaction, query: Omit<KpisSettlementsQuery, 'direction'>, directions: readonly KpisDirection[]): Promise<Record<KpisDirection, KpisSettlementsFacts>> {
  assertDate(query.from, 'from');
  assertDate(query.to, 'to');
  const base = sql`
      FROM (SELECT s.tenant_id, s.company_id, s.installment_id, s.bank_account_id, s.paid_on, s.principal_cents
              FROM public.fin_settlements AS s
             WHERE s.tenant_id = ${query.tenantId} AND s.company_id = ${query.companyId} AND s.kind = 'baixa'
               AND s.paid_on >= ${query.from}::date AND s.paid_on <= ${query.to}::date AND ${notReversed(query.to)}
            UNION ALL
            SELECT s.tenant_id, s.company_id, s.installment_id, s.bank_account_id, s.paid_on, -s.principal_cents
              FROM public.fin_settlements AS u
              JOIN public.fin_settlements AS s ON s.tenant_id = u.tenant_id AND s.company_id = u.company_id AND s.id = u.reversal_of
             WHERE u.tenant_id = ${query.tenantId} AND u.company_id = ${query.companyId} AND u.kind = 'estorno'
               AND u.paid_on >= ${query.from}::date AND u.paid_on <= ${query.to}::date AND s.paid_on < ${query.from}::date) AS s
      JOIN public.fin_installments AS i ON i.tenant_id = s.tenant_id AND i.company_id = s.company_id AND i.id = s.installment_id
      JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
     WHERE d.direction IN (${sql.join(directions.map((direction) => sql`${direction}`), sql`, `)})
       AND s.bank_account_id IS NOT NULL`;
  const grouped = rowsOf(await tx.execute(sql`
      SELECT d.direction, (s.paid_on - d.competence_date)::text AS days, pg_catalog.sum(s.principal_cents)::bigint::text AS cents
        ${base} AND s.paid_on >= d.competence_date
       GROUP BY d.direction, (s.paid_on - d.competence_date)
      HAVING pg_catalog.sum(s.principal_cents) <> 0
       ORDER BY d.direction, (s.paid_on - d.competence_date)`));
  const totals = rowsOf(await tx.execute(sql`
      SELECT d.direction, pg_catalog.sum(s.principal_cents)::bigint::text AS total_cents,
             COALESCE(pg_catalog.sum(s.principal_cents) FILTER (WHERE s.paid_on < d.competence_date), 0)::bigint::text AS advance_cents,
             pg_catalog.count(*) FILTER (WHERE s.paid_on < d.competence_date AND s.principal_cents > 0)::text AS advance_count,
             pg_catalog.count(*) FILTER (WHERE s.principal_cents < 0)::text AS earlier_reversals
        ${base}
       GROUP BY d.direction`));
  const factsOf = (direction: KpisDirection): KpisSettlementsFacts => {
    const total = totals.find((row) => row.direction === direction);
    return {
      byDays: grouped.filter((row) => row.direction === direction).map((row) => ({ days: safeInt(row.days, 'days'), valueCents: safeInt(row.cents, 'settled_cents') })),
      advanceCents: safeInt(total?.advance_cents ?? '0', 'advance_cents'),
      advanceCount: safeInt(total?.advance_count ?? '0', 'advance_count'),
      earlierReversals: safeInt(total?.earlier_reversals ?? '0', 'earlier_reversals'),
      totalCents: safeInt(total?.total_cents ?? '0', 'total_cents'),
    };
  };
  return { receber: factsOf('receber'), pagar: factsOf('pagar') };
}

export const postgresKpisReader: KpisReader = Object.freeze<KpisReader>({
  async receivables(tx, query) {
    assertDate(query.from, 'from');
    assertDate(query.to, 'to');
    assertDate(query.positionDate, 'positionDate');
    const [row] = rowsOf(await tx.execute(sql`
      WITH due AS (
        SELECT i.id, i.amount_cents, i.due_date
          FROM public.fin_installments AS i
          JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
         WHERE i.tenant_id = ${query.tenantId} AND i.company_id = ${query.companyId}
           AND d.direction = 'receber' AND d.status <> 'cancelado'
           AND i.status NOT IN ('cancelada', 'renegociada')
           AND i.due_date >= ${query.from}::date AND i.due_date <= ${query.to}::date
      ), paid AS (
        SELECT s.installment_id, pg_catalog.sum(s.principal_cents) AS cents
          FROM public.fin_settlements AS s
         WHERE s.tenant_id = ${query.tenantId} AND s.company_id = ${query.companyId} AND s.kind = 'baixa'
           AND s.paid_on <= ${query.positionDate}::date
           AND s.installment_id IN (SELECT due.id FROM due)
           AND ${notReversed(query.positionDate)}
         GROUP BY s.installment_id
      )
      SELECT COALESCE(pg_catalog.sum(due.amount_cents), 0)::bigint::text AS due_cents,
             COALESCE(pg_catalog.sum(CASE WHEN due.due_date <= ${overdueThrough(query.positionDate)}::date
               THEN GREATEST(due.amount_cents - COALESCE(paid.cents, 0), 0) ELSE 0 END), 0)::bigint::text AS overdue_open_cents
        FROM due LEFT JOIN paid ON paid.installment_id = due.id`));
    return { dueCents: safeInt(row?.due_cents ?? '0', 'due_cents'), overdueOpenCents: safeInt(row?.overdue_open_cents ?? '0', 'overdue_open_cents') };
  },

  async settlements(tx, query) {
    if (query.direction !== 'receber' && query.direction !== 'pagar') throw new Error('REPORT_KPIS_DIRECTION_INVALID');
    return (await readSettlements(tx, query, [query.direction]))[query.direction];
  },

  bothSettlements: (tx, query) => readSettlements(tx, query, ['receber', 'pagar']),
});
