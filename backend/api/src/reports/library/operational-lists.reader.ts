import { sql } from 'drizzle-orm';

import { overdueCutoff } from '../../finance/ledger/ledger.types.js';
import { capabilityStatusFromRecord, isCapabilityInstalled } from '../../workspace-records/workspace-capability-lifecycle.js';
import { keysetAfter, keysetColumn, keysetOrderBy, keysetPage } from '../engine/index.js';
import { conversationOverdue, firstFilled, ownerCondition, rowsOf, safeInt, unitCondition } from '../indicators/operational-summary.reader.js';
import { periodTitlesFromWhere, titleViewsCondition } from '../indicators/period-titles.sql.js';

import type { SQL } from 'drizzle-orm';
import type { FinanceDirection, InstallmentStatus } from '../../../../shared/src/finance.js';
import type { BusinessDate, Period } from '../../../../shared/src/report-period.js';
import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { KeysetKey, KeysetRow } from '../engine/index.js';
import type { TitleViews } from '../indicators/period-titles.sql.js';

/*
 * FIX-L1 (R-F6-33): leituras das listas que a antiga página de Relatórios exportava, paginadas NO BANCO e só no `tx` recebido (READ
 * ONLY REPEATABLE READ do motor). O recorte de cada fonte (demonstração, apagado, dono, unidade, visibilidade do financeiro) é o mesmo
 * do resumo operacional (`operational-summary.reader.ts`), para o arquivo e o cartão nunca divergirem.
 */

type Scope = { tenantId: string; companyId: string };
/** `after` = a chave da última linha já vista (cursor): a página começa depois dela, sem `offset`. */
export type PageWindow = { limit: number; offset: number; after?: readonly string[] };
/** `ownerId` = "só os seus" (null = todos). */
export type OwnedQuery = Scope & { ownerId: string | null };
export type TitlesQuery = Scope & { timeZone: string; period: Period; today: BusinessDate; views: TitleViews };

export interface TitleFact extends KeysetRow {
  id: string;
  direction: FinanceDirection;
  partyName: string | null;
  description: string;
  amountCents: number;
  openCents: number;
  status: InstallmentStatus;
  overdue: boolean;
  dueDate: BusinessDate;
  paidOn: BusinessDate | null;
}

export interface TitlesTotals {
  total: number;
  amountCents: number;
  /** A mesma soma refeita por outro caminho: as pagas pelas baixas e as demais pelo dia da criação. */
  paidSourceCents: number;
  otherSourceCents: number;
}

export interface OpportunityFact extends KeysetRow { id: string; title: string; contactName: string | null; valueCents: number; stage: string; pipeline: string; status: 'aberta' | 'ganha' | 'perdida' }
export interface TaskFact extends KeysetRow { id: string; title: unknown; owner: unknown; priority: unknown; status: unknown; dueAt: unknown }
export interface CatalogFact extends KeysetRow { id: string; sku: string; name: string; type: string; unit: string; salePriceCents: number; active: boolean }
export interface ConversationFact extends KeysetRow { id: string; customerName: string; channel: string; priority: string; status: string; assignee: string | null; overdue: boolean }
export interface PosSaleFact extends KeysetRow { id: string; businessDate: string; itemsCount: number; totalCents: number; seller: string | null }

export type PosSalesQuery = OwnedQuery & {
  timeZone: string;
  period: Period;
  /** `null` só para o dono; lista vazia = só vendas sem unidade. */
  businessUnitIds: string[] | null;
  shiftId: string | null;
  terminalId: string | null;
  sellerId: string | null;
};

export interface OperationalListsReader {
  titles(tx: DatabaseTransaction, query: TitlesQuery, window: PageWindow): Promise<TitleFact[]>;
  titlesTotals(tx: DatabaseTransaction, query: TitlesQuery): Promise<TitlesTotals>;
  /** Oportunidades de todos os funis, em qualquer situação, na ordem do quadro. */
  opportunities(tx: DatabaseTransaction, query: OwnedQuery, window: PageWindow): Promise<{ total: number; openValueCents: number; items: OpportunityFact[] }>;
  tasks(tx: DatabaseTransaction, query: OwnedQuery, window: PageWindow): Promise<{ total: number; items: TaskFact[] }>;
  catalog(tx: DatabaseTransaction, query: OwnedQuery, window: PageWindow): Promise<{ total: number; items: CatalogFact[] }>;
  conversations(tx: DatabaseTransaction, query: OwnedQuery & { now: string }, window: PageWindow): Promise<{ total: number; items: ConversationFact[] }>;
  /** Vendas concluídas do caixa, da mais recente para a mais antiga, com a quantidade de itens (linhas) de cada uma. */
  posSales(tx: DatabaseTransaction, query: PosSalesQuery, window: PageWindow): Promise<{ total: number; totalCents: number; itemsCount: number; items: PosSaleFact[] }>;
  /** Módulos que a empresa desligou (DEC-34: sem registro, o módulo está ligado). */
  disabledModules(tx: DatabaseTransaction, scope: Scope): Promise<ReadonlySet<string>>;
}

const text = (value: unknown): string => String(value ?? '');
const textOrNull = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value : null);
/** Uma linha a mais: ela só diz se existe continuação (`keysetPage`). */
const paging = (window: PageWindow): SQL => sql`LIMIT ${window.limit + 1} OFFSET ${window.offset}`;

/** A ordem de cada lista, num lugar só: vale para o ORDER BY, para a chave da linha e para continuar depois dela. */
export const LIST_KEYS = Object.freeze({
  titles: [
    { expression: sql`i.due_date`, direction: 'asc', kind: 'data' }, { expression: sql`d.created_at`, direction: 'asc', kind: 'instante' }, { expression: sql`i.id`, direction: 'asc', kind: 'uuid' },
  ],
  opportunities: [
    { expression: sql`f.is_default`, direction: 'desc', kind: 'booleano' }, { expression: sql`f."position"`, direction: 'asc', kind: 'inteiro' }, { expression: sql`f.id`, direction: 'asc', kind: 'uuid' },
    { expression: sql`s."position"`, direction: 'asc', kind: 'inteiro' }, { expression: sql`s.id`, direction: 'asc', kind: 'uuid' }, { expression: sql`o."position"`, direction: 'asc', kind: 'inteiro' },
    { expression: sql`o.id`, direction: 'asc', kind: 'uuid' },
  ],
  tasks: [{ expression: sql`r.created_at`, direction: 'desc', kind: 'instante' }, { expression: sql`r.id`, direction: 'asc', kind: 'uuid' }],
  catalog: [{ expression: sql`pg_catalog.lower(c.name)`, direction: 'asc', kind: 'texto' }, { expression: sql`c.id`, direction: 'asc', kind: 'uuid' }],
  conversations: [{ expression: sql`c.updated_at`, direction: 'desc', kind: 'instante' }, { expression: sql`c.id`, direction: 'asc', kind: 'uuid' }],
  posSales: [{ expression: sql`s.created_at`, direction: 'desc', kind: 'instante' }, { expression: sql`s.id`, direction: 'asc', kind: 'uuid' }],
} as const satisfies Record<string, readonly KeysetKey[]>);
const sameId = (column: SQL, id: string | null): SQL => (id === null ? sql`TRUE` : sql`${column} = ${id.toLowerCase()}::uuid`);

async function select(tx: DatabaseTransaction, query: SQL): Promise<Array<Record<string, unknown>>> {
  return rowsOf(await tx.execute(query));
}

export const postgresOperationalListsReader: OperationalListsReader = Object.freeze<OperationalListsReader>({
  async titles(tx, query, window) {
    const cutoff = overdueCutoff(query.today);
    return keysetPage(await select(tx, sql`
      SELECT i.id::text AS id, d.direction, party.name AS party_name, d.description, i.amount_cents::text AS amount_cents, i.status,
             (CASE WHEN i.status IN ('aberta', 'parcial') THEN i.amount_cents - i.paid_cents ELSE 0 END)::text AS open_cents,
             (i.status IN ('aberta', 'parcial') AND i.amount_cents > i.paid_cents AND i.due_date <= ${cutoff}::date) AS overdue,
             pg_catalog.to_char(i.due_date, 'YYYY-MM-DD') AS due_date, pg_catalog.to_char(p.paid_on, 'YYYY-MM-DD') AS paid_on, ${keysetColumn(LIST_KEYS.titles)}
        FROM (SELECT i.id, pago.paid_on ${periodTitlesFromWhere(query, query.views)}) AS p
        JOIN public.fin_installments AS i ON i.id = p.id AND i.tenant_id = ${query.tenantId} AND i.company_id = ${query.companyId}
        JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
        LEFT JOIN public.parties AS party ON party.tenant_id = d.tenant_id AND party.company_id = d.company_id AND party.id = d.party_id
       WHERE ${keysetAfter(LIST_KEYS.titles, window.after)}
       ORDER BY ${keysetOrderBy(LIST_KEYS.titles)} ${paging(window)}`), window.limit, (row): TitleFact => ({
      id: text(row.id), direction: row.direction === 'pagar' ? 'pagar' : 'receber', partyName: textOrNull(row.party_name), description: text(row.description),
      amountCents: safeInt(row.amount_cents), openCents: safeInt(row.open_cents), status: row.status as InstallmentStatus, overdue: row.overdue === true,
      dueDate: text(row.due_date), paidOn: textOrNull(row.paid_on),
    }));
  },

  async titlesTotals(tx, query) {
    const [row = {}] = await select(tx, sql`SELECT pg_catalog.count(*)::text AS total, COALESCE(pg_catalog.sum(i.amount_cents), 0)::text AS amount
      ${periodTitlesFromWhere(query, query.views)}`);
    const [source = {}] = await select(tx, sql`
      WITH pagas AS (
        SELECT s.installment_id FROM public.fin_settlements AS s
          LEFT JOIN public.fin_settlements AS r ON r.tenant_id = s.tenant_id AND r.company_id = s.company_id AND r.kind = 'estorno' AND r.reversal_of = s.id
         WHERE s.tenant_id = ${query.tenantId} AND s.company_id = ${query.companyId} AND s.kind = 'baixa' AND r.id IS NULL
         GROUP BY s.installment_id HAVING pg_catalog.max(s.paid_on) BETWEEN ${query.period.from}::date AND ${query.period.to}::date
      )
      SELECT COALESCE(pg_catalog.sum(i.amount_cents) FILTER (WHERE i.status = 'paga' AND i.id IN (SELECT installment_id FROM pagas)), 0)::text AS pagas,
             COALESCE(pg_catalog.sum(i.amount_cents) FILTER (WHERE i.status <> 'paga'
               AND (d.created_at AT TIME ZONE ${query.timeZone})::date BETWEEN ${query.period.from}::date AND ${query.period.to}::date), 0)::text AS demais
        FROM public.fin_installments AS i
        JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
       WHERE i.tenant_id = ${query.tenantId} AND i.company_id = ${query.companyId} AND ${titleViewsCondition(query.views)}`);
    return { total: safeInt(row.total), amountCents: safeInt(row.amount), paidSourceCents: safeInt(source.pagas), otherSourceCents: safeInt(source.demais) };
  },

  async opportunities(tx, query, window) {
    const fromWhere = sql`FROM public.crm_opportunities AS o
      JOIN public.crm_stages AS s ON s.tenant_id = o.tenant_id AND s.company_id = o.company_id AND s.pipeline_id = o.pipeline_id AND s.id = o.stage_id
      JOIN public.crm_pipelines AS f ON f.tenant_id = o.tenant_id AND f.company_id = o.company_id AND f.id = o.pipeline_id
      WHERE o.tenant_id = ${query.tenantId} AND o.company_id = ${query.companyId} AND o.deleted_at IS NULL AND o.is_demo = false
        AND ${ownerCondition(sql`o.owner_id`, query.ownerId)}`;
    const [sums = {}] = await select(tx, sql`SELECT pg_catalog.count(*)::text AS total,
      COALESCE(pg_catalog.sum((o.value * 100)::bigint) FILTER (WHERE o.status = 'aberta'), 0)::text AS aberto ${fromWhere}`);
    const items = keysetPage(await select(tx, sql`
      SELECT o.id::text AS id, o.title, o.contact_name, (o.value * 100)::bigint::text AS value_cents, s.name AS stage, f.name AS pipeline, o.status, ${keysetColumn(LIST_KEYS.opportunities)} ${fromWhere}
         AND ${keysetAfter(LIST_KEYS.opportunities, window.after)}
       ORDER BY ${keysetOrderBy(LIST_KEYS.opportunities)} ${paging(window)}`), window.limit, (row): OpportunityFact => ({
        id: text(row.id), title: text(row.title), contactName: textOrNull(row.contact_name), valueCents: safeInt(row.value_cents), stage: text(row.stage),
        pipeline: text(row.pipeline), status: row.status as OpportunityFact['status'],
      }));
    return { total: safeInt(sums.total), openValueCents: safeInt(sums.aberto), items };
  },

  async tasks(tx, query, window) {
    const fromWhere = sql`FROM public.workspace_records AS r
      WHERE r.tenant_id = ${query.tenantId} AND r.company_id = ${query.companyId} AND r.resource = 'tasks' AND r.deleted_at IS NULL
        AND COALESCE(r.data -> '__demo', 'false'::jsonb) <> 'true'::jsonb AND ${ownerCondition(sql`r.data ->> 'ownerId'`, query.ownerId)}`;
    const [count = {}] = await select(tx, sql`SELECT pg_catalog.count(*)::text AS total ${fromWhere}`);
    const items = keysetPage(await select(tx, sql`
      SELECT r.id::text AS id, pg_catalog.jsonb_build_object('title', r.data -> 'title', 'name', r.data -> 'name', 'owner', r.data -> 'owner',
               'createdByAgent', r.data -> 'createdByAgent', 'priority', r.data -> 'priority', 'status', r.data -> 'status', 'dueAt', r.data -> 'dueAt',
               'dueDate', r.data -> 'dueDate', 'deadline', r.data -> 'deadline') AS data, ${keysetColumn(LIST_KEYS.tasks)} ${fromWhere}
         AND ${keysetAfter(LIST_KEYS.tasks, window.after)}
       ORDER BY ${keysetOrderBy(LIST_KEYS.tasks)} ${paging(window)}`), window.limit, (row): TaskFact => {
      const data = (typeof row.data === 'object' && row.data !== null ? row.data : {}) as Record<string, unknown>;
      return {
        id: text(row.id), title: firstFilled(data, ['title', 'name']), owner: firstFilled(data, ['owner', 'createdByAgent']), priority: data.priority,
        status: data.status, dueAt: firstFilled(data, ['dueAt', 'dueDate', 'deadline']),
      };
    });
    return { total: safeInt(count.total), items };
  },

  async catalog(tx, query, window) {
    const fromWhere = sql`FROM public.catalog_items AS c WHERE c.tenant_id = ${query.tenantId} AND c.company_id = ${query.companyId}
      AND c.deleted_at IS NULL AND c.is_demo = false AND ${ownerCondition(sql`c.owner_id`, query.ownerId)}`;
    const [count = {}] = await select(tx, sql`SELECT pg_catalog.count(*)::text AS total ${fromWhere}`);
    const items = keysetPage(await select(tx, sql`
      SELECT c.id::text AS id, c.sku, c.name, c.type, c.unit, (c.sale_price * 100)::bigint::text AS price_cents, c.active, ${keysetColumn(LIST_KEYS.catalog)} ${fromWhere}
         AND ${keysetAfter(LIST_KEYS.catalog, window.after)}
       ORDER BY ${keysetOrderBy(LIST_KEYS.catalog)} ${paging(window)}`), window.limit, (row): CatalogFact => ({
      id: text(row.id), sku: text(row.sku), name: text(row.name), type: text(row.type), unit: text(row.unit), salePriceCents: safeInt(row.price_cents), active: row.active === true,
    }));
    return { total: safeInt(count.total), items };
  },

  async conversations(tx, query, window) {
    const fromWhere = sql`FROM public.inbox_conversations AS c
      WHERE c.tenant_id = ${query.tenantId} AND c.company_id = ${query.companyId} AND ${ownerCondition(sql`c.assignee_actor_id`, query.ownerId)}`;
    const [count = {}] = await select(tx, sql`SELECT pg_catalog.count(*)::text AS total ${fromWhere}`);
    const items = keysetPage(await select(tx, sql`
      SELECT c.id::text AS id, c.customer_name, c.channel, c.priority, c.status, c.assignee_actor_id, COALESCE(${conversationOverdue(query.now)}, FALSE) AS overdue, ${keysetColumn(LIST_KEYS.conversations)} ${fromWhere}
         AND ${keysetAfter(LIST_KEYS.conversations, window.after)}
       ORDER BY ${keysetOrderBy(LIST_KEYS.conversations)} ${paging(window)}`), window.limit, (row): ConversationFact => ({
      id: text(row.id), customerName: text(row.customer_name), channel: text(row.channel), priority: text(row.priority), status: text(row.status),
      assignee: textOrNull(row.assignee_actor_id), overdue: row.overdue === true,
    }));
    return { total: safeInt(count.total), items };
  },

  async posSales(tx, query, window) {
    // O mesmo recorte do resumo (`posSales`): concluídas, unidade de quem vê e "só os seus" = quem abriu o turno.
    const fromWhere = sql`FROM public.pos_sales AS s
      LEFT JOIN public.pos_cash_registers AS r ON r.id = s.register_id AND r.tenant_id = s.tenant_id AND r.company_id = s.company_id
      LEFT JOIN LATERAL (SELECT pg_catalog.count(*) AS itens FROM public.pos_sale_items AS i
        WHERE i.tenant_id = s.tenant_id AND i.company_id = s.company_id AND i.sale_id = s.id) AS linhas ON TRUE
      WHERE s.tenant_id = ${query.tenantId} AND s.company_id = ${query.companyId} AND s.deleted_at IS NULL AND s.status <> 'cancelada'
        AND ${unitCondition(sql`s.business_unit_id`, query.businessUnitIds)} AND s.business_date BETWEEN ${query.period.from}::date AND ${query.period.to}::date
        AND ${ownerCondition(sql`r.created_by`, query.ownerId)} AND ${ownerCondition(sql`r.created_by`, query.sellerId)}
        AND ${sameId(sql`s.register_id`, query.shiftId)} AND ${sameId(sql`s.terminal_id`, query.terminalId)}`;
    const [sums = {}] = await select(tx, sql`SELECT pg_catalog.count(*)::text AS total, COALESCE(pg_catalog.sum(s.total_cents), 0)::text AS total_cents,
      COALESCE(pg_catalog.sum(linhas.itens), 0)::text AS itens ${fromWhere}`);
    const items = keysetPage(await select(tx, sql`
      SELECT s.id::text AS id, s.business_date::text AS business_date, linhas.itens::text AS itens,
             s.total_cents::text AS total_cents, COALESCE(NULLIF(pg_catalog.btrim(s.vendor), ''), r.operator) AS seller, ${keysetColumn(LIST_KEYS.posSales)} ${fromWhere}
         AND ${keysetAfter(LIST_KEYS.posSales, window.after)}
       ORDER BY ${keysetOrderBy(LIST_KEYS.posSales)} ${paging(window)}`), window.limit, (row): PosSaleFact => ({
      id: text(row.id), businessDate: text(row.business_date), itemsCount: safeInt(row.itens), totalCents: safeInt(row.total_cents), seller: textOrNull(row.seller),
    }));
    return { total: safeInt(sums.total), totalCents: safeInt(sums.total_cents), itemsCount: safeInt(sums.itens), items };
  },

  async disabledModules(tx, scope) {
    const rows = await select(tx, sql`
      SELECT r.data ->> 'moduleId' AS module_id, pg_catalog.jsonb_build_object('status', r.data -> 'status', 'enabled', r.data -> 'enabled') AS state
        FROM public.workspace_records AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.resource = 'modules' AND r.deleted_at IS NULL
         AND r.data ->> 'recordType' = 'module_state' ORDER BY r.id`);
    return new Set(rows.flatMap((row) => (typeof row.module_id === 'string'
      && !isCapabilityInstalled(capabilityStatusFromRecord((row.state ?? {}) as Record<string, unknown>)) ? [row.module_id] : [])));
  },
});
