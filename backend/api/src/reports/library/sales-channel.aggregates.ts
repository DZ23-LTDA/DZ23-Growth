import { sql } from 'drizzle-orm';

import { assertSafeCents } from '../../../../shared/src/money.js';
import { POS_MIRROR_ORIGIN, SALE_ITEM_NET, UUID, collectedTaxJoin, posItemTaxes, rowsOf, safeInt, saleItemTaxJoin, unitFilter } from './sales-channel.sql.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { SalesScope } from '../../sales/sales.types.js';

/*
 * FIX-REV-A (achado A2 da revisão da F6; REQ-F6-031): as somas do relatório de vendas por canal feitas NO BANCO, sem trazer venda por
 * venda. Só leem, no `tx` do relatório. As regras são as MESMAS dos serviços da F2 (`SalesReportService`) e da F5-R1
 * (`PosSalesReportService`), centavo a centavo; `f6-vendas-equivalencia.integration.test.ts` compara os dois caminhos em dados variados.
 *
 * - Canal Vendas: venda confirmada pela data de emissão; os espelhos do caixa (origem `pdv`) saem antes de contar. Por item: valor da linha
 *   menos o desconto rateado gravado; rótulo = descrição na venda mais antiga.
 * - Canal PDV: venda concluída pelo dia gravado nela. Por item: linha pela NBR 5891 (meio-par) menos o desconto da linha e a parte do
 *   desconto da venda (maior resto; empate = a primeira linha), como `allocateProportionally`; rótulo = nome na venda mais antiga.
 * - R27-B6: faturamento sem os impostos cobrados do cliente, pela composição da venda (`collectedTaxJoin`); `taxesCents` guarda o que saiu.
 * Não há limite por quantidade de vendas: vale o tempo-limite da consulta (`REPORT_TIMEOUT`, que pede um período menor).
 */

export type ChannelGrouping = 'canal' | 'dia' | 'mes' | 'vendedor' | 'cliente' | 'item';

/** Uma linha do canal: `key` é a do dia (AAAA-MM-DD), a do mês (AAAA-MM) ou a do vendedor, cliente ou item, sem o prefixo do canal. */
export interface ChannelGroup { key: string; label: string; count: number; cents: number }

export interface SalesChannelFacts {
  /** Sem os espelhos do caixa. */
  count: number;
  cents: number;
  groups: ChannelGroup[];
  /** CBS, IBS, IPI e ICMS-ST cobrados nestas vendas e fora de `cents`; ausente = nenhum. */
  taxesCents?: number;
  /** Todas as origens e só os espelhos, para a conferência: o total cobrado, com os impostos. */
  allCents: number;
  mirrorCents: number;
}

export interface PosChannelFacts {
  count: number;
  cents: number;
  /** Como em `SalesChannelFacts`. */
  taxesCents?: number;
  groups: ChannelGroup[];
  /** Σ das vendas somadas grupo a grupo, comparada com `cents` na conferência. */
  groupedCents: number;
}

export interface SalesChannelQuery {
  scope: SalesScope;
  period: { from: string; to: string };
  grouping: ChannelGrouping;
  /** "Só os seus": só as vendas desta pessoa (dono da venda em Vendas; quem abriu o turno no caixa). `null` = todas. */
  ownerId: string | null;
}
export interface PosChannelQuery extends SalesChannelQuery {
  businessUnitIds: readonly string[];
  /** Por item: pares (`sale_id`, `product_id` em minúsculas) somados numa linha à parte, com `APART_SUFFIX` na chave. */
  apart?: SQL;
}
export const APART_SUFFIX = '|a-parte';

export interface SalesChannelAggregates {
  sales(query: SalesChannelQuery): Promise<SalesChannelFacts>;
  pos(query: PosChannelQuery): Promise<PosChannelFacts>;
}

export const NO_SELLER_KEY = 'sem-vendedor';
export const NO_CLIENT_KEY = 'sem-cliente';
export const NO_SELLER = 'Sem vendedor';
const NO_CLIENT = 'Sem cliente informado';
const UNNAMED_SELLER = 'Operador sem nome';
const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

/** "05/12/2026" para o dia, "dezembro de 2026" para o mês. */
export function periodKeyLabel(key: string): string {
  const [year, month, day] = key.split('-');
  return day === undefined ? `${MONTHS[Number(month) - 1] ?? month} de ${year}` : `${day}/${month}/${year}`;
}

const uuidArray = (ids: readonly string[]): SQL => sql`${sql.param([...new Set(ids.filter((id) => UUID.test(id)).map((id) => id.toLowerCase()))])}::uuid[]`;

/** Nome de cada pessoa ou vendedor do cadastro, numa consulta só (id em minúsculas). */
async function names(tx: DatabaseTransaction, scope: SalesScope, table: 'parties' | 'salespeople', ids: readonly string[]): Promise<Map<string, string>> {
  if (!ids.some((id) => UUID.test(id))) return new Map();
  const rows = rowsOf(await tx.execute(sql`SELECT t.id::text AS id, t.name FROM public.${sql.raw(table)} AS t
    WHERE t.tenant_id = ${scope.tenantId} AND t.company_id = ${scope.companyId} AND t.id = ANY (${uuidArray(ids)})`));
  return new Map(rows.map((row) => [String(row.id), String(row.name)]));
}

/** Rótulo de vendedor e cliente do canal Vendas (os da F2). */
export async function salesLabels(tx: DatabaseTransaction, scope: SalesScope, grouping: 'vendedor' | 'cliente', keys: readonly string[]): Promise<Map<string, string>> {
  const found = await names(tx, scope, grouping === 'vendedor' ? 'salespeople' : 'parties', keys);
  return new Map(keys.map((key) => [key, grouping === 'vendedor' && key === NO_SELLER_KEY ? NO_SELLER : found.get(key) ?? (grouping === 'vendedor' ? 'Vendedor removido' : 'Cliente removido')]));
}

/** Rótulo do cliente do canal PDV (o caixa guarda o cliente como texto). */
export async function posClientLabels(tx: DatabaseTransaction, scope: SalesScope, keys: ReadonlyArray<string | null>): Promise<Map<string | null, string>> {
  const found = await names(tx, scope, 'parties', keys.filter((key): key is string => key !== null));
  return new Map(keys.map((key) => [key, key ? found.get(key.toLowerCase()) ?? 'Cliente do caixa sem cadastro' : NO_CLIENT]));
}

export const posSellerLabel = (ownerId: string | null, operator: string | null): string => (ownerId ? operator?.trim() || UNNAMED_SELLER : NO_SELLER);

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const sumOf = (values: readonly number[]): number => values.reduce((sum, value) => assertSafeCents(sum + value), 0);

export function postgresSalesAggregates(tx: DatabaseTransaction): SalesChannelAggregates {
  return {
    async sales({ scope, period, grouping, ownerId }) {
      const where = sql`s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.kind = 'venda' AND s.status = 'confirmada' AND s.deleted_at IS NULL
        AND s.issue_date BETWEEN ${period.from}::date AND ${period.to}::date${ownerId === null ? sql`` : sql` AND s.owner_id = ${ownerId}`}`;
      const key = grouping === 'dia' ? sql`s.issue_date` : grouping === 'vendedor' ? sql`s.salesperson_id` : grouping === 'cliente' ? sql`s.party_id` : sql`pg_catalog.date_trunc('month', s.issue_date::timestamp)::date`;
      const rows = rowsOf(await tx.execute(sql`
        SELECT ${key}::text AS key, pg_catalog.count(*) FILTER (WHERE s.origin <> ${POS_MIRROR_ORIGIN})::text AS n,
               (COALESCE(pg_catalog.sum(s.total) FILTER (WHERE s.origin <> ${POS_MIRROR_ORIGIN}) * 100, 0) - COALESCE(pg_catalog.sum(tax.cents) FILTER (WHERE s.origin <> ${POS_MIRROR_ORIGIN}), 0))::bigint::text AS cents,
               COALESCE(pg_catalog.sum(tax.cents) FILTER (WHERE s.origin <> ${POS_MIRROR_ORIGIN}), 0)::bigint::text AS tax_cents,
               COALESCE(pg_catalog.sum(s.total) * 100, 0)::bigint::text AS all_cents,
               COALESCE(pg_catalog.sum(s.total) FILTER (WHERE s.origin = ${POS_MIRROR_ORIGIN}) * 100, 0)::bigint::text AS mirror_cents
          FROM public.sales_documents AS s ${collectedTaxJoin(scope, 'vendas', sql`s.id`)} WHERE ${where} GROUP BY 1`));
      const own = rows.map((row) => ({ key: text(row.key) ?? NO_SELLER_KEY, count: safeInt(row.n, 'sales_count'), cents: safeInt(row.cents, 'sales_cents') })).filter((row) => row.count > 0);
      let groups: ChannelGroup[] = [];
      const count = own.reduce((sum, row) => sum + row.count, 0);
      if (grouping === 'item') groups = await withLargeScan(tx, count, () => salesItems(tx, scope, where));
      else if (grouping === 'vendedor' || grouping === 'cliente') {
        const labels = await salesLabels(tx, scope, grouping, own.map((row) => row.key));
        groups = own.map((row) => ({ ...row, label: labels.get(row.key)! }));
      } else if (grouping !== 'canal') {
        groups = own.map((row) => ({ ...row, key: grouping === 'mes' ? row.key.slice(0, 7) : row.key })).map((row) => ({ ...row, label: periodKeyLabel(row.key) }));
      }
      return {
        count, cents: sumOf(own.map((row) => row.cents)), groups, taxesCents: sumOf(rows.map((row) => safeInt(row.tax_cents, 'sales_taxes'))),
        allCents: sumOf(rows.map((row) => safeInt(row.all_cents, 'sales_all'))), mirrorCents: sumOf(rows.map((row) => safeInt(row.mirror_cents, 'sales_mirror'))),
      };
    },
    async pos({ scope, period, grouping, ownerId, businessUnitIds, apart }) {
      const register = sql`LEFT JOIN public.pos_cash_registers AS r ON r.id = s.register_id AND r.tenant_id = s.tenant_id AND r.company_id = s.company_id`;
      const from = sql`FROM public.pos_sales AS s ${collectedTaxJoin(scope, 'pdv', sql`s.id`)} ${ownerId === null ? sql`` : register}`;
      const net = sql`(s.total_cents - COALESCE(tax.cents, 0))`;
      const where = sql`s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.deleted_at IS NULL AND ${unitFilter(sql`s.business_unit_id`, { businessUnitIds })}
        AND s.business_date BETWEEN ${period.from}::date AND ${period.to}::date${ownerId === null ? sql`` : sql` AND r.created_by = ${ownerId}`}`;
      const valid = sql`${where} AND s.status = 'concluida'`;
      const [total] = rowsOf(await tx.execute(sql`SELECT pg_catalog.count(*)::text AS n, COALESCE(pg_catalog.sum(${net}), 0)::text AS cents, COALESCE(pg_catalog.sum(tax.cents), 0)::text AS tax_cents ${from} WHERE ${valid}`));
      const totals = { count: safeInt(total?.n ?? '0', 'pos_count'), cents: safeInt(total?.cents ?? '0', 'pos_total'), taxesCents: safeInt(total?.tax_cents ?? '0', 'pos_taxes') };

      let groups: ChannelGroup[];
      if (grouping === 'vendedor') {
        // Nome do vendedor = operador do turno da venda mais recente dele, contando as canceladas (regra da F5-R1): a maior chave instante+id.
        const rows = rowsOf(await tx.execute(sql`
          WITH shift AS (
            SELECT s.register_id, pg_catalog.count(*) FILTER (WHERE s.status = 'concluida') AS n, COALESCE(pg_catalog.sum(${net}) FILTER (WHERE s.status = 'concluida'), 0) AS cents,
                   pg_catalog.max((pg_catalog.lpad(pg_catalog.floor(EXTRACT(EPOCH FROM s.created_at) * 1000)::bigint::text, 15, '0') || s.id::text) COLLATE "C") AS last_sale
              ${from} WHERE ${where} GROUP BY 1
          )
          SELECT r.created_by AS key, pg_catalog.sum(g.n)::text AS n, pg_catalog.sum(g.cents)::text AS cents, (pg_catalog.array_agg(r.operator ORDER BY g.last_sale DESC))[1] AS operator
            FROM shift AS g LEFT JOIN public.pos_cash_registers AS r ON r.id = g.register_id AND r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId}
           GROUP BY 1`));
        groups = rows.map((row) => ({ key: text(row.key) ?? NO_SELLER_KEY, label: posSellerLabel(text(row.key), text(row.operator)), count: safeInt(row.n, 'pos_count'), cents: safeInt(row.cents, 'pos_cents') }))
          .filter((row) => row.count > 0);
      } else if (grouping === 'cliente') {
        const rows = rowsOf(await tx.execute(sql`SELECT s.client_id AS key, pg_catalog.count(*)::text AS n, pg_catalog.sum(${net})::text AS cents ${from} WHERE ${valid} GROUP BY 1`));
        const labels = await posClientLabels(tx, scope, rows.map((row) => text(row.key)));
        groups = rows.map((row) => ({ key: text(row.key) ?? NO_CLIENT_KEY, label: labels.get(text(row.key))!, count: safeInt(row.n, 'pos_count'), cents: safeInt(row.cents, 'pos_cents') }));
      } else {
        const rows = rowsOf(await tx.execute(sql`SELECT s.business_date::text AS key, pg_catalog.count(*)::text AS n, pg_catalog.sum(${net})::text AS cents ${from} WHERE ${valid} GROUP BY s.business_date`));
        const byKey = new Map<string, ChannelGroup>();
        for (const row of rows) {
          const key = grouping === 'mes' ? String(row.key).slice(0, 7) : String(row.key);
          const group = byKey.get(key) ?? { key, label: periodKeyLabel(key), count: 0, cents: 0 };
          group.count += safeInt(row.n, 'pos_count');
          group.cents = assertSafeCents(group.cents + safeInt(row.cents, 'pos_cents'));
          byKey.set(key, group);
        }
        groups = [...byKey.values()];
      }
      const groupedCents = sumOf(groups.map((group) => group.cents));
      if (grouping === 'canal') groups = [];
      if (grouping === 'item') groups = await withLargeScan(tx, totals.count, () => posItems(tx, scope, from, valid, apart));
      return { ...totals, groups, groupedCents };
    },
  };
}

const itemGroup = (row: Record<string, unknown>, labels?: ReadonlyMap<string, string>): ChannelGroup => ({
  key: String(row.key), label: labels?.get(String(row.key)) ?? String(row.label), count: safeInt(row.n, 'item_count'), cents: safeInt(row.cents, 'item_cents'),
});

/** Por item do canal Vendas: cada venda conta uma vez por item. O nome só é procurado venda a venda para o item que mudou de nome no período. */
async function salesItems(tx: DatabaseTransaction, scope: SalesScope, where: SQL): Promise<ChannelGroup[]> {
  const from = sql`FROM public.sales_documents AS s JOIN public.sales_document_items AS i ON i.tenant_id = s.tenant_id AND i.company_id = s.company_id AND i.document_id = s.id
    ${collectedTaxJoin(scope, 'vendas', sql`s.id`)} ${saleItemTaxJoin(scope)}
    WHERE ${where} AND s.origin <> ${POS_MIRROR_ORIGIN}`;
  const rows = rowsOf(await tx.execute(sql`
    SELECT d.item_id::text AS key, pg_catalog.count(*)::text AS n, (pg_catalog.sum(d.net) * 100)::bigint::text AS cents, pg_catalog.min(d.first_name) AS label,
           pg_catalog.min(d.first_name) = pg_catalog.max(d.last_name) AS one_name
      FROM (SELECT i.item_id, i.document_id, pg_catalog.sum(${SALE_ITEM_NET}) AS net,
                   pg_catalog.min(i.description COLLATE "C") AS first_name, pg_catalog.max(i.description COLLATE "C") AS last_name ${from} GROUP BY 1, 2) AS d
     GROUP BY 1`));
  const renamed = rows.filter((row) => row.one_name !== true).map((row) => String(row.key));
  const labels = renamed.length === 0 ? [] : rowsOf(await tx.execute(sql`SELECT DISTINCT ON (i.item_id) i.item_id::text AS key, i.description AS label ${from} AND i.item_id = ANY (${uuidArray(renamed)})
    ORDER BY i.item_id, s.issue_date, s.number, s.id DESC, i."position", i.id`));
  const byKey = new Map(labels.map((row) => [String(row.key), String(row.label)]));
  return rows.map((row) => itemGroup(row, byKey));
}

/** Acima disto a soma por item lê as tabelas inteiras (junção por hash) em vez de buscar venda por venda. */
const MANY_SALES = 5_000;
/** Até aqui (R$ 30 milhões) desconto × linha cabe em inteiro de 64 bits; acima, a mesma conta em `numeric`. */
const INT64_SAFE_FACTOR = 3_000_000_000;

/**
 * Período grande por item: 200 mil vendas com 600 mil linhas passaram de 7 s para menos da metade (medido em `evidencias/F06/FIX-REV-A`). A regra
 * de acesso por linha de `pos_sale_items` engana o planejador, que escolhia buscar venda por venda. Vale só para estas consultas: volta ao que era.
 */
async function withLargeScan<T>(tx: DatabaseTransaction, sales: number, work: () => Promise<T>): Promise<T> {
  if (sales <= MANY_SALES) return work();
  const [before] = rowsOf(await tx.execute(sql`SELECT pg_catalog.current_setting('enable_nestloop') AS nestloop, pg_catalog.current_setting('jit') AS jit, pg_catalog.current_setting('work_mem') AS memory`));
  const apply = (nestloop: string, jit: string, memory: string) => tx.execute(sql`SELECT pg_catalog.set_config('enable_nestloop', ${nestloop}, true), pg_catalog.set_config('jit', ${jit}, true), pg_catalog.set_config('work_mem', ${memory}, true)`);
  await apply('off', 'off', '64MB');
  // Se a consulta falha, a transação (ou o ponto de retorno) desfeita já devolve os valores.
  const result = await work();
  await apply(String(before?.nestloop), String(before?.jit), String(before?.memory));
  return result;
}

/**
 * Por item do canal PDV: as linhas são lidas UMA vez (`lines`) e somadas por produto; a parte de cada linha no desconto da venda só é calculada nas
 * vendas com desconto, e o produto repetido na mesma venda conta uma venda só. Rótulo = nome na venda mais antiga (e na primeira linha dela).
 */
async function posItems(tx: DatabaseTransaction, scope: SalesScope, from: SQL, valid: SQL, apart?: SQL): Promise<ChannelGroup[]> {
  const pairs = (alias: 'i' | 't'): SQL => apart ? sql`LEFT JOIN apart AS u ON u.sale_id = ${sql.raw(alias)}.sale_id AND u.product_id = pg_catalog.lower(${sql.raw(alias)}.product_id)` : sql``;
  const product = (alias: 'i' | 't'): SQL => apart ? sql`(${sql.raw(alias)}.product_id || CASE WHEN u.sale_id IS NULL THEN '' ELSE ${APART_SUFFIX} END)` : sql`${sql.raw(alias)}.product_id`;
  const items = sql`FROM v JOIN public.pos_sale_items AS i ON i.sale_id = v.id ${pairs('i')} WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId}`;
  // Milésimos × centavos ÷ 1000 com meio-par, em inteiros, menos o desconto da linha. Uma unidade é o próprio preço.
  const gross = sql`((i.quantity * 1000)::bigint * i.unit_price_cents)`;
  const line = sql`(CASE WHEN i.quantity = 1 THEN i.unit_price_cents
    ELSE ${gross} / 1000 + CASE WHEN ${gross} % 1000 > 500 OR (${gross} % 1000 = 500 AND (${gross} / 1000) % 2 = 1) THEN 1 ELSE 0 END END - i.discount_cents)`;
  const small = sql`w.discount_cents < ${INT64_SAFE_FACTOR}::bigint AND w.weight < ${INT64_SAFE_FACTOR}::bigint`;
  const rows = rowsOf(await tx.execute(sql`
    WITH ${apart ? sql`apart AS MATERIALIZED (${apart}), ` : sql``}v AS (SELECT s.id, s.discount_cents, s.created_at ${from} WHERE ${valid}),
    lines AS MATERIALIZED (SELECT i.sale_id, ${product('i')} AS product_id, i.name, i.created_at, i.id, v.created_at AS sold_at, v.discount_cents, ${line} AS cents ${items}),
    repeated AS MATERIALIZED (SELECT l.sale_id FROM lines AS l GROUP BY l.sale_id, pg_catalog.hashtextextended(l.product_id, 0) HAVING pg_catalog.count(*) > 1),
    weighted AS (
      SELECT l.sale_id, l.product_id, l.created_at, l.id, l.discount_cents, GREATEST(l.cents, 0) AS weight, (pg_catalog.sum(GREATEST(l.cents, 0)) OVER (PARTITION BY l.sale_id))::bigint AS total
        FROM lines AS l WHERE l.discount_cents > 0
    ),
    floored AS (
      SELECT w.sale_id, w.product_id, w.created_at, w.id, w.discount_cents,
             CASE WHEN ${small} THEN w.discount_cents * w.weight / w.total ELSE pg_catalog.div(w.discount_cents::numeric * w.weight, w.total)::bigint END AS share,
             CASE WHEN ${small} THEN w.discount_cents * w.weight % w.total ELSE pg_catalog.mod(w.discount_cents::numeric * w.weight, w.total)::bigint END AS rest
        FROM weighted AS w WHERE w.total > 0
    ),
    ranked AS (
      SELECT f.product_id, f.share, f.discount_cents - pg_catalog.sum(f.share) OVER (PARTITION BY f.sale_id) AS left_over,
             pg_catalog.row_number() OVER (PARTITION BY f.sale_id ORDER BY f.rest DESC, f.created_at, f.id) AS place FROM floored AS f
    ),
    products AS MATERIALIZED (
      SELECT l.product_id, pg_catalog.count(*) AS n, pg_catalog.sum(l.cents) AS cents, pg_catalog.min(l.name COLLATE "C") AS first_name, pg_catalog.max(l.name COLLATE "C") AS last_name FROM lines AS l GROUP BY 1
    ),
    parts AS (
      SELECT p.product_id, p.n, p.cents, CASE WHEN p.first_name = p.last_name THEN p.first_name END AS label FROM products AS p
      UNION ALL
      SELECT p.product_id, 1 - p.n, 0, NULL FROM (
        SELECT l.product_id, l.sale_id, pg_catalog.count(*) AS n FROM lines AS l WHERE l.sale_id IN (SELECT r.sale_id FROM repeated AS r) GROUP BY 1, 2) AS p WHERE p.n > 1
      UNION ALL
      SELECT r.product_id, 0, -pg_catalog.sum(r.share) - pg_catalog.count(*) FILTER (WHERE r.place <= r.left_over), NULL FROM ranked AS r GROUP BY 1
      UNION ALL
      SELECT (SELECT pg_catalog.min(p.product_id) FROM products AS p WHERE pg_catalog.lower(p.product_id) = t.product_id), 0, -pg_catalog.sum(t.cents), NULL
        FROM (${apart ? sql`SELECT t.sale_id, ${product('t')} AS product_id, t.cents FROM (${posItemTaxes(scope)}) AS t ${pairs('t')}` : posItemTaxes(scope)}) AS t WHERE t.sale_id IN (SELECT v.id FROM v) AND t.product_id IN (SELECT pg_catalog.lower(p.product_id) FROM products AS p) GROUP BY t.product_id
      UNION ALL
      SELECT o.product_id, 0, 0, o.name FROM (
        SELECT DISTINCT ON (l.product_id) l.product_id, l.name FROM lines AS l WHERE l.product_id IN (SELECT p.product_id FROM products AS p WHERE p.first_name <> p.last_name)
         ORDER BY l.product_id, l.sold_at, l.sale_id, l.created_at, l.id) AS o
    )
    SELECT p.product_id AS key, pg_catalog.sum(p.n)::text AS n, pg_catalog.sum(p.cents)::text AS cents, pg_catalog.max(p.label) AS label FROM parts AS p GROUP BY 1`));
  return rows.map((row) => itemGroup(row));
}