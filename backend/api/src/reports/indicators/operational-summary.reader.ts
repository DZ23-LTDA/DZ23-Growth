import { sql } from 'drizzle-orm';

import { sumCents } from '../../../../shared/src/money.js';
import { PostgresDashboardSettled } from '../../dashboard/dashboard-finance.source.js';
import { DrizzleFinanceLedgerRepository } from '../../finance/ledger/ledger.repository.js';

import type { SQL } from 'drizzle-orm';
import type { BusinessDate, Period } from '../../../../shared/src/report-period.js';
import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { TitleVisibility } from '../../finance/ledger/ledger.types.js';

/*
 * F6-I1 (REQ-F6-009; ADR-0009 §2.1, §2.6, §2.10): leituras do resumo operacional, TODAS na transação do motor
 * (`ctx.tx`, READ ONLY REPEATABLE READ com tempo-limite; nenhuma segunda conexão, nenhuma escrita). Só SELECT.
 *
 * - Dinheiro sempre em centavos inteiros (`bigint` → inteiro seguro); `numeric` de dinheiro vira centavos no SQL
 *   (`(valor * 100)::bigint`, exato para 2 casas) e nunca é lido como `Number`.
 * - Período = dias de negócio no fuso da empresa: `[from 00:00, to + 1 dia 00:00)` convertidos para instante no próprio
 *   banco (`AT TIME ZONE`), a mesma forma do relatório do caixa (F5-R1).
 * - Financeiro: a MESMA regra do Início (`/api/dashboard/summary`) — recebido pelo leitor de caixa do Início
 *   (`PostgresDashboardSettled`) e em aberto/vencido pela soma da lista de títulos (`listTitles`, F3-B5), com a mesma
 *   visibilidade (`titleVisibilityFor`). Nada é recalculado aqui.
 * - Unidade de negócio (só o caixa tem): `null` = dono (todas); lista vazia = só vendas sem unidade, NUNCA "sem filtro".
 */

export interface OperationalReadScope {
  tenantId: string;
  companyId: string;
  /** `null` só para o dono (todas as unidades); para os demais, a lista (vazia = só registros sem unidade). */
  businessUnitIds: string[] | null;
  timeZone: string;
  period: Period;
  /** "Hoje" da empresa (corte de vencida dos títulos). */
  today: BusinessDate;
}

/** Tarefa como a lista de tarefas a filtra (campos que a regra e o acesso usam). */
export interface OperationalTaskRecord {
  id: string;
  status: unknown;
  /** Prazo cru (o primeiro preenchido entre `dueAt`, `dueDate` e `deadline`, como no Início). */
  dueAt: unknown;
  ownerId?: unknown;
  bankAccountId?: unknown;
  costCenterId?: unknown;
}

export interface OperationalSummaryReader {
  /** Clientes (papel `customer`): total na data e novos no período. `ownerId` = "só os seus" (null = todos). */
  customers(tx: DatabaseTransaction, scope: OperationalReadScope, ownerId: string | null): Promise<{ totalCount: number; newCount: number }>;
  /** Oportunidades: abertas (posição, com o valor) e ganhas/perdidas pela data de ganho/perda no período. */
  opportunities(tx: DatabaseTransaction, scope: OperationalReadScope, ownerId: string | null): Promise<{ openCount: number; openValueCents: number; wonCount: number; lostCount: number }>;
  /** Tarefas (registros de trabalho `tasks`), sem demonstração nem apagadas; o filtro de acesso é do serviço. */
  tasks(tx: DatabaseTransaction, scope: OperationalReadScope): Promise<OperationalTaskRecord[]>;
  activeProducts(tx: DatabaseTransaction, scope: OperationalReadScope, ownerId: string | null): Promise<number>;
  /** Conversas não resolvidas; `assigneeId` = "só as suas" (null = todas). */
  pendingConversations(tx: DatabaseTransaction, scope: OperationalReadScope, assigneeId: string | null): Promise<number>;
  /** Contas a receber pelo razão, com a visibilidade de quem vê (a regra do Início). */
  receivables(tx: DatabaseTransaction, scope: OperationalReadScope, view: TitleVisibility): Promise<{ receivedCents: number; openCents: number; overdueCents: number }>;
  /** Vendas concluídas do caixa (PDV v2) no período; `ownerId` = quem abriu o turno ("só os seus"). */
  posSales(tx: DatabaseTransaction, scope: OperationalReadScope, ownerId: string | null): Promise<{ totalCents: number; count: number }>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** bigint do Postgres (texto) → inteiro seguro; fora da faixa → erro (nunca número aproximado). */
function safeInt(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/u.test(value)) {
    const big = BigInt(value);
    if (big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= BigInt(Number.MIN_SAFE_INTEGER)) return Number(big);
  }
  throw new Error(`OPERATIONAL_SUMMARY_INTEGER_OUT_OF_RANGE:${String(value)}`);
}

function firstRow(result: unknown): Record<string, unknown> {
  const rows = (result as { rows?: unknown }).rows;
  return Array.isArray(rows) && rows.length > 0 ? (rows[0] as Record<string, unknown>) : {};
}

function rowsOf(result: unknown): Array<Record<string, unknown>> {
  const rows = (result as { rows?: unknown }).rows;
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
}

/** Instante de início do dia `date` no fuso (`date 00:00` local). */
const dayStart = (date: string, timeZone: string): SQL => sql`((${date}::date)::timestamp AT TIME ZONE ${timeZone})`;
/** Instante de início do dia seguinte a `date` no fuso. */
const dayAfter = (date: string, timeZone: string): SQL => sql`((${date}::date + 1)::timestamp AT TIME ZONE ${timeZone})`;
const inPeriod = (column: SQL, scope: OperationalReadScope): SQL =>
  sql`(${column} >= ${dayStart(scope.period.from, scope.timeZone)} AND ${column} < ${dayAfter(scope.period.to, scope.timeZone)})`;

/** Recorte de unidade explícito (além do RLS): dono → sem recorte; lista vazia → só sem unidade; lista → sem unidade ou uma delas. */
export function unitCondition(column: SQL, businessUnitIds: readonly string[] | null): SQL {
  if (businessUnitIds === null) return sql`TRUE`;
  const units = [...new Set(businessUnitIds.filter((id) => UUID.test(id)).map((id) => id.toLowerCase()))].sort();
  if (units.length === 0) return sql`${column} IS NULL`;
  return sql`(${column} IS NULL OR ${column} = ANY (${`{${units.join(',')}}`}::uuid[]))`;
}

const ownerCondition = (column: SQL, ownerId: string | null): SQL => (ownerId === null ? sql`TRUE` : sql`${column} = ${ownerId}`);

const DUE_KEYS = ['dueAt', 'dueDate', 'deadline'] as const;

/** O primeiro texto preenchido entre as chaves (como `string()` do Início); senão o primeiro valor presente. */
function firstFilled(data: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    const value = data[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return undefined;
}

export const postgresOperationalSummaryReader: OperationalSummaryReader = Object.freeze<OperationalSummaryReader>({
  async customers(tx, scope, ownerId) {
    const row = firstRow(await tx.execute(sql`
      SELECT pg_catalog.count(*)::text AS total,
             pg_catalog.count(*) FILTER (WHERE ${inPeriod(sql`p.created_at`, scope)})::text AS novos
        FROM public.parties AS p
       WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.deleted_at IS NULL AND p.is_demo = false
         AND 'customer' = ANY (p.roles) AND ${ownerCondition(sql`p.owner_id`, ownerId)}`));
    return { totalCount: safeInt(row.total), newCount: safeInt(row.novos) };
  },

  async opportunities(tx, scope, ownerId) {
    const row = firstRow(await tx.execute(sql`
      SELECT pg_catalog.count(*) FILTER (WHERE o.status = 'aberta')::text AS abertas,
             COALESCE(pg_catalog.sum((o.value * 100)::bigint) FILTER (WHERE o.status = 'aberta'), 0)::text AS aberto_cents,
             pg_catalog.count(*) FILTER (WHERE o.status = 'ganha' AND o.won_at IS NOT NULL AND ${inPeriod(sql`o.won_at`, scope)})::text AS ganhas,
             pg_catalog.count(*) FILTER (WHERE o.status = 'perdida' AND o.lost_at IS NOT NULL AND ${inPeriod(sql`o.lost_at`, scope)})::text AS perdidas
        FROM public.crm_opportunities AS o
       WHERE o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId} AND o.deleted_at IS NULL AND o.is_demo = false
         AND ${ownerCondition(sql`o.owner_id`, ownerId)}`));
    return { openCount: safeInt(row.abertas), openValueCents: safeInt(row.aberto_cents), wonCount: safeInt(row.ganhas), lostCount: safeInt(row.perdidas) };
  },

  async tasks(tx, scope) {
    const rows = rowsOf(await tx.execute(sql`
      SELECT r.id::text AS id,
             pg_catalog.jsonb_build_object('status', r.data -> 'status', 'dueAt', r.data -> 'dueAt', 'dueDate', r.data -> 'dueDate',
               'deadline', r.data -> 'deadline', 'ownerId', r.data -> 'ownerId', 'bankAccountId', r.data -> 'bankAccountId',
               'costCenterId', r.data -> 'costCenterId') AS data
        FROM public.workspace_records AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.resource = 'tasks' AND r.deleted_at IS NULL
         AND COALESCE(r.data -> '__demo', 'false'::jsonb) <> 'true'::jsonb
       ORDER BY r.id`));
    return rows.map((row) => {
      const data = (typeof row.data === 'object' && row.data !== null ? row.data : {}) as Record<string, unknown>;
      return {
        id: String(row.id), status: data.status, dueAt: firstFilled(data, DUE_KEYS),
        ownerId: data.ownerId, bankAccountId: data.bankAccountId, costCenterId: data.costCenterId,
      };
    });
  },

  async activeProducts(tx, scope, ownerId) {
    const row = firstRow(await tx.execute(sql`
      SELECT pg_catalog.count(*)::text AS ativos
        FROM public.catalog_items AS c
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.deleted_at IS NULL AND c.is_demo = false
         AND c.active = true AND ${ownerCondition(sql`c.owner_id`, ownerId)}`));
    return safeInt(row.ativos);
  },

  async pendingConversations(tx, scope, assigneeId) {
    const row = firstRow(await tx.execute(sql`
      SELECT pg_catalog.count(*)::text AS pendentes
        FROM public.inbox_conversations AS c
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.status <> 'resolved'
         AND ${ownerCondition(sql`c.assignee_actor_id`, assigneeId)}`));
    return safeInt(row.pendentes);
  },

  async receivables(tx, scope, view) {
    const finance = { tenantId: scope.tenantId, companyId: scope.companyId };
    const days = await new PostgresDashboardSettled().settledByDay(tx, finance, 'receber', view, { from: scope.period.from, to: scope.period.to });
    const titles = await new DrizzleFinanceLedgerRepository().listTitles(tx, finance, { direction: 'receber', today: scope.today, page: 1, pageSize: 1 }, view);
    return { receivedCents: sumCents(days.map((day) => day.cents)), openCents: titles.sums.openCents, overdueCents: titles.sums.overdueCents };
  },

  async posSales(tx, scope, ownerId) {
    const row = firstRow(await tx.execute(sql`
      SELECT pg_catalog.count(*)::text AS vendas, COALESCE(pg_catalog.sum(s.total_cents), 0)::text AS total_cents
        FROM public.pos_sales AS s
        LEFT JOIN public.pos_cash_registers AS r ON r.id = s.register_id AND r.tenant_id = s.tenant_id AND r.company_id = s.company_id
       WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.deleted_at IS NULL AND s.status <> 'cancelada'
         AND ${unitCondition(sql`s.business_unit_id`, scope.businessUnitIds)} AND ${inPeriod(sql`s.created_at`, scope)}
         AND ${ownerCondition(sql`r.created_by`, ownerId)}`));
    return { totalCents: safeInt(row.total_cents), count: safeInt(row.vendas) };
  },
});
