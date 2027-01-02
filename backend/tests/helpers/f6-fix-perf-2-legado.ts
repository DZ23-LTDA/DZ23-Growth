import { sql } from 'drizzle-orm';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../api/src/database/connection/client.js';

/*
 * F6 FIX-PERF-2: as consultas do conjunto `vendas_itens` e do financeiro dos indicadores com a MESMA LÓGICA de 7a4a88734, adaptadas para o teste.
 * Servem só de gabarito para o teste de equivalência e NÃO chamam o código do produto: os pedaços que vinham de funções (base sem espelhos,
 * meio-par em milésimos, recorte de unidade) estão escritos aqui, para uma mudança neles aparecer como diferença. Não é
 * cópia literal: essas funções estão por extenso, não há paginação e o escopo de quem vê chega pronto. O produto não usa este arquivo.
 */

export interface LegacyItemsScope {
  tenantId: string;
  companyId: string;
  from: string;
  to: string;
  /** "Só os seus" em Vendas e no caixa: o id da pessoa; `null` = todas. */
  salesOwnerId: string | null;
  posOwnerId: string | null;
  /** Vê o caixa? */
  pos: boolean;
  units: 'all' | readonly string[];
}
export type LegacyDimension = 'produto' | 'cliente' | 'vendedor' | 'canal' | 'origem' | 'dia' | 'mes';
export type LegacyMeasure = 'faturamento_liquido' | 'vendas_quantidade' | 'quantidade_itens';
export interface LegacyFilters { cliente?: string[]; produto?: string[]; vendedor?: string[]; canal?: string[]; origem?: string[]; descricao?: string }
export interface LegacySelection { dimensions: readonly LegacyDimension[]; measures: readonly LegacyMeasure[]; filters?: LegacyFilters; sort?: ReadonlyArray<{ key: string; direction: 'asc' | 'desc' }> }

const UUID_TEXT = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const list = (values: readonly string[], uuid: boolean): SQL => sql.join(values.map((value) => (uuid ? sql`${value}::uuid` : sql`${value}`)), sql`, `);

function soldItems(scope: LegacyItemsScope): SQL {
  const scaled = sql`(i.quantity * 1000)`;
  const milli = sql`(CASE WHEN abs(${scaled} - trunc(${scaled})) = 0.5 THEN trunc(${scaled}) + abs(mod(trunc(${scaled}), 2)) * sign(${scaled}) ELSE round(${scaled}) END)::bigint`;
  const sales = sql`SELECT d.tenant_id, d.company_id, d.id, 'vendas'::text AS canal, d.origin, d.party_id, 'Cliente sem cadastro'::text AS cliente_rotulo,
      d.salesperson_id, 'Sem vendedor'::text AS vendedor_rotulo, d.issue_date,
      COALESCE(i.variant_id, i.item_id) AS item_id, i.description, NULL::text AS nome_item, ${milli} AS quantidade_milli,
      ((i.line_total - i.allocated_discount) * 100)::bigint AS valor_cents
    FROM public.sales_documents AS d
    JOIN public.sales_document_items AS i ON i.tenant_id = d.tenant_id AND i.company_id = d.company_id AND i.document_id = d.id
    WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId}
      AND (d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.kind = 'venda' AND d.status = 'confirmada' AND d.deleted_at IS NULL AND d.origin <> 'pdv')
      AND d.issue_date BETWEEN ${scope.from}::date AND ${scope.to}::date${scope.salesOwnerId === null ? sql`` : sql` AND d.owner_id = ${scope.salesOwnerId}`}`;
  if (!scope.pos) return sales;

  const units = scope.units === 'all' ? sql`` : scope.units.length === 0 ? sql` AND ps.business_unit_id IS NULL`
    : sql` AND (ps.business_unit_id IS NULL OR ps.business_unit_id IN (${list(scope.units, true)}))`;
  const pos = sql`SELECT k.tenant_id, k.company_id, k.sale_id AS id, 'pdv'::text AS canal, 'pdv'::text AS origin,
      CASE WHEN k.client_id ~ ${UUID_TEXT} THEN pg_catalog.lower(k.client_id)::uuid END AS party_id,
      CASE WHEN k.client_id IS NULL THEN 'Sem cliente informado' ELSE 'Cliente do caixa sem cadastro' END AS cliente_rotulo,
      NULL::uuid AS salesperson_id, COALESCE('Caixa: ' || k.operator, 'Caixa sem operador') AS vendedor_rotulo, k.business_date AS issue_date,
      k.item_id, k.nome AS description, k.nome AS nome_item, k.quantidade_milli,
      k.linha_cents - k.parte_piso - CASE WHEN k.posicao_resto <= k.sobra THEN 1 ELSE 0 END AS valor_cents
    FROM (
      SELECT w.*, ROW_NUMBER() OVER (PARTITION BY w.sale_id ORDER BY w.resto DESC, w.ordem ASC) AS posicao_resto,
             w.desconto_rateado - (SUM(w.parte_piso) OVER (PARTITION BY w.sale_id))::bigint AS sobra
        FROM (
          SELECT b.*,
                 CASE WHEN b.rateia THEN (b.desconto_venda * b.linha_cents) / b.soma_linhas ELSE 0 END AS parte_piso,
                 CASE WHEN b.rateia THEN (b.desconto_venda * b.linha_cents) % b.soma_linhas ELSE 0 END AS resto,
                 CASE WHEN b.rateia THEN b.desconto_venda ELSE 0 END AS desconto_rateado
            FROM (
              SELECT l.*, (SUM(l.linha_cents) OVER (PARTITION BY l.sale_id))::bigint AS soma_linhas,
                     (l.desconto_venda > 0 AND bool_or(l.linha_cents > 0) OVER (PARTITION BY l.sale_id)
                       AND SUM(l.linha_cents) OVER (PARTITION BY l.sale_id) > 0) AS rateia
                FROM (
                  SELECT ps.tenant_id, ps.company_id, pi.sale_id, ps.client_id, r.operator, ps.business_date, pi.name AS nome, ps.discount_cents AS desconto_venda,
                         CASE WHEN pi.product_id ~ ${UUID_TEXT} THEN pg_catalog.lower(pi.product_id)::uuid END AS item_id,
                         (pi.quantity * 1000)::bigint AS quantidade_milli,
                         ROW_NUMBER() OVER (PARTITION BY pi.sale_id ORDER BY pi.created_at, pi.id) AS ordem,
                         (g.bruto / 1000) + CASE WHEN (g.bruto % 1000) * 2 > 1000 OR ((g.bruto % 1000) * 2 = 1000 AND (g.bruto / 1000) % 2 = 1) THEN 1 ELSE 0 END
                           - pi.discount_cents AS linha_cents
                    FROM public.pos_sale_items AS pi
                    JOIN public.pos_sales AS ps ON ps.tenant_id = pi.tenant_id AND ps.company_id = pi.company_id AND ps.id = pi.sale_id
                    LEFT JOIN public.pos_cash_registers AS r ON r.tenant_id = ps.tenant_id AND r.company_id = ps.company_id AND r.id = ps.register_id
                    CROSS JOIN LATERAL (SELECT (pi.quantity * 1000)::bigint * pi.unit_price_cents AS bruto) AS g
                   WHERE pi.tenant_id = ${scope.tenantId} AND pi.company_id = ${scope.companyId}
                     AND ps.tenant_id = ${scope.tenantId} AND ps.company_id = ${scope.companyId} AND ps.deleted_at IS NULL AND ps.status = 'concluida'
                     AND ps.business_date BETWEEN ${scope.from}::date AND ${scope.to}::date${units}${scope.posOwnerId === null ? sql`` : sql` AND r.created_by = ${scope.posOwnerId}`}
                ) AS l
            ) AS b
        ) AS w
    ) AS k`;
  return sql`${sales} UNION ALL ${pos}`;
}

const DIMENSIONS: Readonly<Record<LegacyDimension, { sql: SQL; groupKey?: SQL }>> = {
  produto: { sql: sql`COALESCE(p.name, pv.nome, s.nome_item, 'Produto sem cadastro')`, groupKey: sql`s.item_id` },
  cliente: { sql: sql`COALESCE(pa.name, s.cliente_rotulo)`, groupKey: sql`s.party_id` },
  vendedor: { sql: sql`COALESCE(sp.name, s.vendedor_rotulo)`, groupKey: sql`s.salesperson_id` },
  canal: { sql: sql`s.canal` },
  origem: { sql: sql`s.origin` },
  dia: { sql: sql`to_char(s.issue_date, 'YYYY-MM-DD')` },
  mes: { sql: sql`to_char(s.issue_date, 'YYYY-MM')` },
};
const MEASURES: Readonly<Record<LegacyMeasure, SQL>> = {
  faturamento_liquido: sql`COALESCE(SUM(s.valor_cents), 0)::bigint`,
  vendas_quantidade: sql`COUNT(DISTINCT s.id)::bigint`,
  quantidade_itens: sql`COALESCE(SUM(s.quantidade_milli), 0)::bigint`,
};

function filtersOf(filters: LegacyFilters): SQL[] {
  const found: SQL[] = [];
  if (filters.cliente) found.push(sql`(s.party_id IN (${list(filters.cliente, true)}))`);
  if (filters.produto) found.push(sql`((s.item_id IN (${list(filters.produto, true)}) OR pv.item_id IN (${list(filters.produto, true)})))`);
  if (filters.vendedor) found.push(sql`(s.salesperson_id IN (${list(filters.vendedor, true)}))`);
  if (filters.canal) found.push(sql`(s.canal IN (${list(filters.canal, false)}))`);
  if (filters.origem) found.push(sql`(s.origin IN (${list(filters.origem, false)}))`);
  if (filters.descricao !== undefined) found.push(sql`(s.description ILIKE ${`%${filters.descricao.replace(/[\\%_]/gu, (char) => `\\${char}`)}%`} ESCAPE '\\')`);
  return found;
}

/** As linhas do construtor (`vendas_itens`) como a consulta antiga as dava: mesmos valores, mesma ordem. Inteiros em texto. */
export async function legacySoldItemRows(tx: DatabaseTransaction, scope: LegacyItemsScope, selection: LegacySelection): Promise<Array<Record<string, string | null>>> {
  const groupBy = selection.dimensions.flatMap((key) => { const found = DIMENSIONS[key]; return found.groupKey ? [found.sql, found.groupKey] : [found.sql]; });
  const orderBy = [...(selection.sort ?? []).map((sort) => (sort.direction === 'desc' ? sql`${sql.identifier(sort.key)} DESC` : sql`${sql.identifier(sort.key)} ASC`)), ...groupBy.map((expression) => sql`${expression} ASC`)];
  const columns = [...selection.dimensions.map((key) => sql`${DIMENSIONS[key].sql} AS ${sql.identifier(key)}`), ...selection.measures.map((key) => sql`${MEASURES[key]} AS ${sql.identifier(key)}`)];
  const result = await tx.execute(sql`SELECT ${sql.join(columns, sql`, `)}
    FROM public.companies AS emp
    JOIN (${soldItems(scope)}) AS s ON TRUE
    LEFT JOIN public.catalog_items AS p ON p.tenant_id = s.tenant_id AND p.company_id = s.company_id AND p.id = s.item_id
    LEFT JOIN (
      SELECT v.id, v.item_id, ci.name || COALESCE(' (' || (
               SELECT string_agg(a.key || ': ' || btrim(a.value #>> '{}'), ', ' ORDER BY a.posicao)
                 FROM jsonb_each(CASE WHEN jsonb_typeof(v.attributes) = 'object' THEN v.attributes ELSE '{}'::jsonb END) WITH ORDINALITY AS a(key, value, posicao)
                WHERE jsonb_typeof(a.value) = 'string' AND btrim(a.value #>> '{}') <> ''
             ) || ')', '') AS nome
        FROM public.catalog_item_variants AS v
        JOIN public.catalog_items AS ci ON ci.tenant_id = v.tenant_id AND ci.company_id = v.company_id AND ci.id = v.item_id
       WHERE v.tenant_id = ${scope.tenantId} AND v.company_id = ${scope.companyId}
    ) AS pv ON pv.id = s.item_id
    LEFT JOIN public.parties AS pa ON pa.tenant_id = s.tenant_id AND pa.company_id = s.company_id AND pa.id = s.party_id
    LEFT JOIN public.salespeople AS sp ON sp.tenant_id = s.tenant_id AND sp.company_id = s.company_id AND sp.id = s.salesperson_id
    WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND emp.tenant_id = ${scope.tenantId} AND emp.id::text = ${scope.companyId}
      AND (s.issue_date BETWEEN ${scope.from}::date AND ${scope.to}::date)${sql.join(filtersOf(selection.filters ?? {}).map((filter) => sql` AND ${filter}`), sql``)}
    ${groupBy.length > 0 ? sql`GROUP BY ${sql.join(groupBy, sql`, `)} ORDER BY ${sql.join(orderBy, sql`, `)}` : sql``}`);
  return (result.rows as Array<Record<string, unknown>>).map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, value === null ? null : String(value)])));
}

export interface LegacyFinanceQuery { tenantId: string; companyId: string; from: string; to: string }
const int = (value: unknown): number => {
  if (!/^-?\d+$/u.test(String(value)) || !Number.isSafeInteger(Number(value))) throw new Error('LEGACY_INTEGER_INVALID');
  return Number(value);
};

/**
 * PMR e PMP dos indicadores. Aqui a regra NÃO é mais a de 7a4a88734: desde a R27 DIN-1 (R-DIN-04) o estorno vale no dia em que acontece,
 * então o que já aconteceu depois do período não muda o período. Por extenso, para cada baixa com dinheiro numa conta:
 * - paga no período e nunca estornada, ou estornada só DEPOIS do último dia dele: conta, com os dias entre a emissão e o pagamento;
 * - paga e estornada DENTRO do período: não conta;
 * - paga ANTES do período e estornada dentro dele: sai o mesmo valor, nos mesmos dias em que tinha entrado;
 * - o resto não é deste período.
 * Pagamento antes da emissão é adiantamento: fica no total e fora dos dias. O banco só entrega as linhas; a regra é aplicada aqui, uma a uma.
 */
export async function referenceKpiSettlements(tx: DatabaseTransaction, query: LegacyFinanceQuery & { direction: 'receber' | 'pagar' }) {
  const rows = (await tx.execute(sql`
    SELECT s.id::text AS id, s.kind, s.reversal_of::text AS reversal_of, s.bank_account_id::text AS account, s.paid_on::text AS paid_on,
           s.principal_cents::text AS cents, d.competence_date::text AS issued_on
      FROM public.fin_settlements AS s
      JOIN public.fin_installments AS i ON i.tenant_id = s.tenant_id AND i.company_id = s.company_id AND i.id = s.installment_id
      JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
     WHERE s.tenant_id = ${query.tenantId} AND s.company_id = ${query.companyId} AND d.direction = ${query.direction}`)).rows as Array<Record<string, string | null>>;
  const undoneOn = new Map(rows.filter((row) => row.kind === 'estorno').map((row) => [row.reversal_of, row.paid_on!]));
  const inPeriod = (day: string) => day >= query.from && day <= query.to;
  const byDays = new Map<number, number>();
  const facts = { advanceCents: 0, advanceCount: 0, earlierReversals: 0, totalCents: 0 };
  for (const row of rows) {
    if (row.kind !== 'baixa' || row.account === null) continue;
    const paidOn = row.paid_on!;
    const undone = undoneOn.get(row.id);
    let cents: number;
    if (inPeriod(paidOn)) {
      if (undone !== undefined && undone <= query.to) continue;
      cents = int(row.cents);
    } else if (paidOn < query.from && undone !== undefined && inPeriod(undone)) {
      cents = -int(row.cents);
      facts.earlierReversals += 1;
    } else continue;
    facts.totalCents += cents;
    const days = (Date.parse(paidOn) - Date.parse(row.issued_on!)) / 86_400_000;
    if (days >= 0) byDays.set(days, (byDays.get(days) ?? 0) + cents);
    else {
      facts.advanceCents += cents;
      if (cents > 0) facts.advanceCount += 1;
    }
  }
  return { byDays: [...byDays].filter(([, cents]) => cents !== 0).sort(([a], [b]) => a - b).map(([days, valueCents]) => ({ days, valueCents })), ...facts };
}

/** CMV da margem (a venda do caixa conta no dia dela): as três somas antigas. */
export async function legacyCmvBySaleDay(tx: DatabaseTransaction, query: LegacyFinanceQuery & { start: Date; end: Date }): Promise<number> {
  const mine = sql`m.tenant_id = ${query.tenantId} AND m.company_id = ${query.companyId} AND m.location_id IS NOT NULL`;
  const pos = sql`ARRAY['pos_sale', 'pos_reversal']::text[]`;
  const [row] = (await tx.execute(sql`
    SELECT (COALESCE((SELECT -pg_catalog.sum(m.value_cents) FROM public.inventory_stock_movements AS m
                       WHERE ${mine} AND m.created_at >= ${query.start} AND m.created_at < ${query.end}
                         AND m.movement_type = ANY(ARRAY['sale_output', 'service_order_consume', 'sale_reversal', 'service_order_reversal']::text[])), 0)
          + COALESCE((SELECT -pg_catalog.sum(m.value_cents) FROM public.inventory_stock_movements AS m
                       WHERE ${mine} AND m.created_at >= ${query.start} AND m.created_at < ${query.end} AND m.movement_type = ANY(${pos})
                         AND NOT EXISTS (SELECT 1 FROM public.pos_sales AS p
                                WHERE p.id = m.sale_id AND p.tenant_id = m.tenant_id AND p.company_id = m.company_id)), 0)
          + COALESCE((SELECT -pg_catalog.sum(m.value_cents) FROM public.pos_sales AS p
                        JOIN public.inventory_stock_movements AS m ON m.sale_id = p.id
                       WHERE p.tenant_id = ${query.tenantId} AND p.company_id = ${query.companyId} AND p.business_date BETWEEN ${query.from}::date AND ${query.to}::date
                         AND ${mine} AND m.movement_type = ANY(${pos})), 0))::text AS cents`)).rows as Array<Record<string, unknown>>;
  return int(row!.cents);
}
