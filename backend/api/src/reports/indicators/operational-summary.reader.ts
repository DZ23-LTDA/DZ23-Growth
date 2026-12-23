import { sql } from 'drizzle-orm';

import { sumCents } from '../../../../shared/src/money.js';
import { PostgresDashboardSettled } from '../../dashboard/dashboard-finance.source.js';
import { DrizzleFinanceLedgerRepository } from '../../finance/ledger/ledger.repository.js';
import { ledgerAccountsCondition, periodTitlesFromWhere, seesEveryTitle, titleViewsCondition } from './period-titles.sql.js';

import type { SQL } from 'drizzle-orm';
import type { BusinessDate, Period } from '../../../../shared/src/report-period.js';
import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { TitleVisibility } from '../../finance/ledger/ledger.types.js';
import type { TitleViews } from './period-titles.sql.js';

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
  priority: unknown;
  /** Prazo cru (o primeiro preenchido entre `dueAt`, `dueDate` e `deadline`, como no Início). */
  dueAt: unknown;
  ownerId?: unknown;
  bankAccountId?: unknown;
  costCenterId?: unknown;
}

/** Blocos cujo número depende do período (só eles têm uma primeira data para "todo o período"). */
export type OperationalPeriodSource = 'clientes' | 'crm' | 'financeiro' | 'caixa';

/** O recorte de quem vê, o mesmo dos números de cada bloco (FIX-F6-W6): sem ele a data mais antiga dos OUTROS apareceria no período. */
export interface OperationalFirstDateReach {
  /** "Só os seus" (`null` = todos). */
  customersOwnerId: string | null;
  opportunitiesOwnerId: string | null;
  posOwnerId: string | null;
  titles: TitleViews;
}

export interface OperationalSummaryReader {
  /** Clientes (papel `customer`): total na data e novos no período. `ownerId` = "só os seus" (null = todos). */
  customers(tx: DatabaseTransaction, scope: OperationalReadScope, ownerId: string | null): Promise<{ totalCount: number; newCount: number }>;
  /** Oportunidades: abertas (posição, com o valor) e ganhas/perdidas pela data de ganho/perda no período. */
  opportunities(tx: DatabaseTransaction, scope: OperationalReadScope, ownerId: string | null): Promise<{ openCount: number; openValueCents: number; wonCount: number; lostCount: number }>;
  /** Tarefas (registros de trabalho `tasks`), sem demonstração nem apagadas; o filtro de acesso é do serviço. */
  tasks(tx: DatabaseTransaction, scope: OperationalReadScope): Promise<OperationalTaskRecord[]>;
  /** Catálogo na data: itens, ativos e quantos são produto e serviço. */
  catalogItems(tx: DatabaseTransaction, scope: OperationalReadScope, ownerId: string | null): Promise<{ totalCount: number; activeCount: number; productsCount: number; servicesCount: number }>;
  /** Conversas na data (`now` = instante da consulta, corte do prazo); `assigneeId` = "só as suas" (null = todas). */
  conversations(tx: DatabaseTransaction, scope: OperationalReadScope, assigneeId: string | null, now: string): Promise<{ totalCount: number; pendingCount: number; overdueCount: number; resolvedCount: number }>;
  /** "Faturas" do período: parcelas a receber e a pagar que a pessoa vê (regra em `period-titles.sql.ts`). */
  periodTitlesCount(tx: DatabaseTransaction, scope: OperationalReadScope, views: TitleViews): Promise<number>;
  /** Dia (fuso da empresa) do primeiro registro das fontes pedidas que ESTA pessoa vê (`reach`); `null` = nenhum. */
  firstActivityDate(tx: DatabaseTransaction, scope: Omit<OperationalReadScope, 'period'>, sources: readonly OperationalPeriodSource[], reach: OperationalFirstDateReach): Promise<BusinessDate | null>;
  /** Aperta o tempo-limite das próximas consultas desta transação. */
  limitTime(tx: DatabaseTransaction, milliseconds: number): Promise<void>;
  /** Contas a receber pelo razão, com a visibilidade de quem vê (a regra do Início). */
  receivables(tx: DatabaseTransaction, scope: OperationalReadScope, view: TitleVisibility): Promise<{ receivedCents: number; openCents: number; overdueCents: number }>;
  /** Vendas concluídas do caixa (PDV v2) no período; `ownerId` = quem abriu o turno ("só os seus"). */
  posSales(tx: DatabaseTransaction, scope: OperationalReadScope, ownerId: string | null): Promise<{ totalCents: number; count: number }>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** bigint do Postgres (texto) → inteiro seguro; fora da faixa → erro (nunca número aproximado). */
export function safeInt(value: unknown): number {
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

export function rowsOf(result: unknown): Array<Record<string, unknown>> {
  const rows = (result as { rows?: unknown }).rows;
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
}

/** Instante de início do dia `date` no fuso (`date 00:00` local). */
const dayStart = (date: string, timeZone: string): SQL => sql`((${date}::date)::timestamp AT TIME ZONE ${timeZone})`;
/** Instante de início do dia seguinte a `date` no fuso. */
const dayAfter = (date: string, timeZone: string): SQL => sql`((${date}::date + 1)::timestamp AT TIME ZONE ${timeZone})`;
export const inPeriod = (column: SQL, scope: Pick<OperationalReadScope, 'period' | 'timeZone'>): SQL =>
  sql`(${column} >= ${dayStart(scope.period.from, scope.timeZone)} AND ${column} < ${dayAfter(scope.period.to, scope.timeZone)})`;

/** Recorte de unidade explícito (além do RLS): dono → sem recorte; lista vazia → só sem unidade; lista → sem unidade ou uma delas. */
export function unitCondition(column: SQL, businessUnitIds: readonly string[] | null): SQL {
  if (businessUnitIds === null) return sql`TRUE`;
  const units = [...new Set(businessUnitIds.filter((id) => UUID.test(id)).map((id) => id.toLowerCase()))].sort();
  if (units.length === 0) return sql`${column} IS NULL`;
  return sql`(${column} IS NULL OR ${column} = ANY (${`{${units.join(',')}}`}::uuid[]))`;
}

export const ownerCondition = (column: SQL, ownerId: string | null): SQL => (ownerId === null ? sql`TRUE` : sql`${column} = ${ownerId}`);

/** Conversa (`c`) não resolvida com o prazo vencido: o da primeira resposta até responder, depois o da solução. Sem prazo nunca atrasa (R-F6-24). */
export const conversationOverdue = (now: string): SQL => sql`(c.status <> 'resolved'
  AND (CASE WHEN c.first_responded_at IS NULL THEN COALESCE(c.first_response_due_at, c.resolution_due_at) ELSE c.resolution_due_at END) < ${now}::timestamptz)`;

const DUE_KEYS = ['dueAt', 'dueDate', 'deadline'] as const;

/** O primeiro texto preenchido entre as chaves (como `string()` do Início); senão o primeiro valor presente. */
export function firstFilled(data: Record<string, unknown>, keys: readonly string[]): unknown {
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
             pg_catalog.jsonb_build_object('status', r.data -> 'status', 'priority', r.data -> 'priority', 'dueAt', r.data -> 'dueAt', 'dueDate', r.data -> 'dueDate',
               'deadline', r.data -> 'deadline', 'ownerId', r.data -> 'ownerId', 'bankAccountId', r.data -> 'bankAccountId',
               'costCenterId', r.data -> 'costCenterId') AS data
        FROM public.workspace_records AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.resource = 'tasks' AND r.deleted_at IS NULL
         AND COALESCE(r.data -> '__demo', 'false'::jsonb) <> 'true'::jsonb
       ORDER BY r.id`));
    return rows.map((row) => {
      const data = (typeof row.data === 'object' && row.data !== null ? row.data : {}) as Record<string, unknown>;
      return {
        id: String(row.id), status: data.status, priority: data.priority, dueAt: firstFilled(data, DUE_KEYS),
        ownerId: data.ownerId, bankAccountId: data.bankAccountId, costCenterId: data.costCenterId,
      };
    });
  },

  async catalogItems(tx, scope, ownerId) {
    const row = firstRow(await tx.execute(sql`
      SELECT pg_catalog.count(*)::text AS total,
             pg_catalog.count(*) FILTER (WHERE c.active = true)::text AS ativos,
             pg_catalog.count(*) FILTER (WHERE c.type = 'produto')::text AS produtos,
             pg_catalog.count(*) FILTER (WHERE c.type = 'servico')::text AS servicos
        FROM public.catalog_items AS c
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.deleted_at IS NULL AND c.is_demo = false
         AND ${ownerCondition(sql`c.owner_id`, ownerId)}`));
    return { totalCount: safeInt(row.total), activeCount: safeInt(row.ativos), productsCount: safeInt(row.produtos), servicesCount: safeInt(row.servicos) };
  },

  async conversations(tx, scope, assigneeId, now) {
    const row = firstRow(await tx.execute(sql`
      SELECT pg_catalog.count(*)::text AS total,
             pg_catalog.count(*) FILTER (WHERE c.status <> 'resolved')::text AS pendentes,
             pg_catalog.count(*) FILTER (WHERE ${conversationOverdue(now)})::text AS atrasadas,
             pg_catalog.count(*) FILTER (WHERE c.status = 'resolved')::text AS resolvidas
        FROM public.inbox_conversations AS c
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND ${ownerCondition(sql`c.assignee_actor_id`, assigneeId)}`));
    return { totalCount: safeInt(row.total), pendingCount: safeInt(row.pendentes), overdueCount: safeInt(row.atrasadas), resolvedCount: safeInt(row.resolvidas) };
  },

  async periodTitlesCount(tx, scope, views) {
    return safeInt(firstRow(await tx.execute(sql`SELECT pg_catalog.count(*)::text AS faturas ${periodTitlesFromWhere(scope, views)}`)).faturas);
  },

  async firstActivityDate(tx, scope, sources, reach) {
    const mine = (alias: SQL): SQL => sql`${alias}.tenant_id = ${scope.tenantId} AND ${alias}.company_id = ${scope.companyId}`;
    const localDay = (instant: SQL): SQL => sql`(${instant} AT TIME ZONE ${scope.timeZone})::date`;
    const first: Readonly<Record<OperationalPeriodSource, SQL>> = {
      clientes: sql`SELECT ${localDay(sql`pg_catalog.min(p.created_at)`)} AS dia FROM public.parties AS p
        WHERE ${mine(sql`p`)} AND p.deleted_at IS NULL AND p.is_demo = false AND 'customer' = ANY (p.roles) AND ${ownerCondition(sql`p.owner_id`, reach.customersOwnerId)}`,
      crm: sql`SELECT ${localDay(sql`pg_catalog.min(LEAST(o.won_at, o.lost_at))`)} AS dia FROM public.crm_opportunities AS o
        WHERE ${mine(sql`o`)} AND o.deleted_at IS NULL AND o.is_demo = false AND ${ownerCondition(sql`o.owner_id`, reach.opportunitiesOwnerId)}`,
      financeiro: seesEveryTitle(reach.titles)
        ? sql`SELECT LEAST((SELECT pg_catalog.min(e.entry_date) FROM public.fin_ledger_entries AS e WHERE ${mine(sql`e`)} AND e.basis = 'caixa'),
            (SELECT ${localDay(sql`pg_catalog.min(d.created_at)`)} FROM public.fin_documents AS d WHERE ${mine(sql`d`)})) AS dia`
        : sql`SELECT LEAST((SELECT pg_catalog.min(e.entry_date) FROM public.fin_ledger_entries AS e
              JOIN public.fin_documents AS d ON d.tenant_id = e.tenant_id AND d.company_id = e.company_id AND d.id = e.document_id
              JOIN public.fin_installments AS i ON i.tenant_id = e.tenant_id AND i.company_id = e.company_id AND i.id = e.installment_id
             WHERE ${mine(sql`e`)} AND e.basis = 'caixa' AND ${titleViewsCondition(reach.titles)} AND ${ledgerAccountsCondition(reach.titles)}),
            (SELECT ${localDay(sql`pg_catalog.min(d.created_at)`)} FROM public.fin_documents AS d
              JOIN public.fin_installments AS i ON i.tenant_id = d.tenant_id AND i.company_id = d.company_id AND i.document_id = d.id
             WHERE ${mine(sql`d`)} AND ${titleViewsCondition(reach.titles)})) AS dia`,
      caixa: sql`SELECT pg_catalog.min(s.business_date) AS dia FROM public.pos_sales AS s
        LEFT JOIN public.pos_cash_registers AS r ON r.id = s.register_id AND r.tenant_id = s.tenant_id AND r.company_id = s.company_id
        WHERE ${mine(sql`s`)} AND s.deleted_at IS NULL AND s.status <> 'cancelada' AND ${unitCondition(sql`s.business_unit_id`, scope.businessUnitIds)}
          AND ${ownerCondition(sql`r.created_by`, reach.posOwnerId)}`,
    };
    if (sources.length === 0) return null;
    const row = firstRow(await tx.execute(sql`SELECT pg_catalog.to_char(pg_catalog.min(f.dia), 'YYYY-MM-DD') AS dia
      FROM (${sql.join(sources.map((source) => first[source]), sql` UNION ALL `)}) AS f`));
    return typeof row.dia === 'string' ? row.dia : null;
  },

  async limitTime(tx, milliseconds) {
    await tx.execute(sql`SELECT pg_catalog.set_config('statement_timeout', ${String(milliseconds)}, true)`);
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
         AND ${unitCondition(sql`s.business_unit_id`, scope.businessUnitIds)} AND s.business_date BETWEEN ${scope.period.from}::date AND ${scope.period.to}::date
         AND ${ownerCondition(sql`r.created_by`, ownerId)}`));
    return { totalCents: safeInt(row.total_cents), count: safeInt(row.vendas) };
  },
});
