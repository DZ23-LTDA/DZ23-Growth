import { sql, type SQL } from 'drizzle-orm';

import { nextBankingDay } from '../../../../shared/src/banking-calendar.js';
import { ratioBp } from '../../../../shared/src/report-compare.js';
import { allocateProportionally } from '../../../../shared/src/money.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { defaultCategoryId } from '../../finance/setup/default-chart.js';
import { OVERDUE_BANKING_DAY_SINCE } from '../library/overdue-rule.js';
import { postgresOperationalRawReader } from './operational-raw.reader.js';
import { NOTHING_LACKING, RULE_SINCE, boughtCredits, ruledPeriod, soldTaxes, undoneTaxes } from './raw-sale-taxes.js';

import type { BusinessDate } from '../../../../shared/src/report-period.js';
import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { AnyLibraryReport } from '../engine/index.js';
import type { OperationalRawBlock } from './operational-raw.reader.js';

/*
 * F6-H1 (REQ-F6-034, REQ-F6-035): os totais da biblioteca recalculados da FONTE BRUTA, com SQL próprio. SÓ LÊ, no `tx`
 * recebido (o MESMO retrato READ ONLY REPEATABLE READ em que o relatório acabou de rodar).
 *
 * Regras deste arquivo:
 * - nenhuma consulta, leitor ou serviço dos relatórios é chamado: reaproveitar a consulta conferida esconderia o defeito.
 *   Onde existe um segundo registro do mesmo fato, a conferência usa esse (evento contábil para o CMV, corrente de saldo do
 *   razão para o valor do movimento, cabeçalho do pedido, rateio do título, saldo guardado do estoque);
 * - o dia é sempre o dia de negócio da EMPRESA (`timeZone`), inclusive no caixa (R-F6-31), convertido no próprio banco;
 * - a rotina lê a empresa inteira, como o dono (RLS da empresa, todas as unidades);
 * - soma em inteiro no banco, devolvida como texto; nada de dinheiro em ponto flutuante.
 *
 * `REPORT_CHECKS` é a lista do que é conferido. Relatório novo na biblioteca entra aqui, ou em `REPORTS_NOT_RECONCILED` com
 * o motivo; todo total do envelope é conferido ou tem o motivo em `notReconciled`. Os testes da H1 falham sem isso.
 */

export interface RawTotalsQuery {
  tenantId: string;
  companyId: string;
  /** Fuso da empresa (IANA). */
  timeZone: string;
  /** "Hoje" da empresa. */
  today: BusinessDate;
  /** Instante da rodada (ISO), o corte de tarefa e de atendimento atrasados. */
  now: string;
  from: BusinessDate;
  to: BusinessDate;
}

/** Total por chave do envelope do relatório; `null` = sem base. */
export type RawTotals = Record<string, number | null>;
export type CheckUnit = 'centavos' | 'milesimos' | 'quantidade' | 'pontos_base' | 'dias';

export interface CheckedTotal {
  /** Chave em `ReportResult.totals`. */
  total: string;
  unit: CheckUnit;
  label: string;
  /** De onde saiu o número da conferência, em texto para gente. */
  source: string;
}

export interface CheckVariant {
  name: string;
  /** Filtros próprios do relatório. */
  query: Readonly<Record<string, string>>;
  /** O relatório só aceita meses inteiros (R-F6-13): o mês corrente é conferido inteiro. */
  wholeMonth?: true;
  totals: readonly CheckedTotal[];
  read(tx: DatabaseTransaction, query: RawTotalsQuery): Promise<RawTotals>;
}

export interface ReportCheck {
  reportKey: string;
  variants: readonly CheckVariant[];
  /** Totais do envelope sem conferência bruta, com o motivo. */
  notReconciled: Readonly<Record<string, string>>;
  /** Linhas do bloco de conferência do próprio relatório que não valem como divergência, com o motivo. */
  ignoredLines?: ReadonlyArray<{ label: RegExp; reason: string }>;
  /** O relatório não tem `totals`: quem o confere é o bloco dele, refeito da fonte bruta. Bloco vazio = não conferido (falha). */
  requiresBlock?: true;
}

/* ------------------------------------------------------------------------------------------------
 * Apoio
 * ---------------------------------------------------------------------------------------------- */

type Row = Record<string, unknown>;

async function one(tx: DatabaseTransaction, query: SQL): Promise<Row> {
  return ((await tx.execute(query)).rows[0] ?? {}) as Row;
}

function big(value: unknown): bigint {
  if (!/^-?\d+$/u.test(String(value))) throw new Error('REPORTS_RECONCILIATION_NUMBER_INVALID');
  return BigInt(String(value));
}

function safe(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) throw new Error('REPORTS_RECONCILIATION_NUMBER_INVALID');
  return Number(value);
}

/** Inteiro do banco (texto) → inteiro seguro; `null` continua `null` ("sem base"). */
const int = (value: unknown): number | null => (value === null ? null : safe(big(value)));

const ratio = (numerator: bigint, denominator: bigint): number | null => (denominator === 0n ? null : safe(divideRoundHalfEven(numerator, denominator)));

const list = (values: readonly string[]): SQL => sql`(${sql.join(values.map((value) => sql`${value}`), sql`, `)})`;
const mine = (alias: string, query: RawTotalsQuery): SQL => {
  const t = sql.raw(alias);
  return sql`${t}.tenant_id = ${query.tenantId} AND ${t}.company_id = ${query.companyId}`;
};
/** Começo do primeiro dia e fim (exclusivo) do último, no relógio da empresa. */
const starts = (query: RawTotalsQuery): SQL => sql`((${query.from}::date)::timestamp AT TIME ZONE ${query.timeZone})`;
const ends = (query: RawTotalsQuery): SQL => sql`((${query.to}::date + 1)::timestamp AT TIME ZONE ${query.timeZone})`;
const during = (column: string, query: RawTotalsQuery): SQL => sql`(${sql.raw(column)} >= ${starts(query)} AND ${sql.raw(column)} < ${ends(query)})`;
const onDays = (column: string, query: RawTotalsQuery): SQL => sql`${sql.raw(column)} BETWEEN ${query.from}::date AND ${query.to}::date`;

const cents = (total: string, label: string, source: string): CheckedTotal => ({ total, unit: 'centavos', label, source });
const count = (total: string, label: string, source: string): CheckedTotal => ({ total, unit: 'quantidade', label, source });

/** Listas operacionais: a rotina lê a empresa inteira, como o dono. */
const EVERY_TITLE = Object.freeze({ costCenterIds: 'all', bankAccountIds: 'all' } as const);
const operational = (block: OperationalRawBlock) => (tx: DatabaseTransaction, query: RawTotalsQuery): Promise<RawTotals> =>
  postgresOperationalRawReader(tx, block, { ...query, ownerId: null, businessUnitIds: null, titles: { receber: EVERY_TITLE, pagar: EVERY_TITLE } });

/* ------------------------------------------------------------------------------------------------
 * Leituras brutas
 * ---------------------------------------------------------------------------------------------- */

/**
 * Compras: entradas e devoluções pela corrente de valor do razão; pedidos pelo cabeçalho. O dia é o do documento de origem (FIX-F6-W6):
 * o movimento leva a hora do banco, instantes depois, e na meia-noite os dois cairiam em dias diferentes. Movimento a mais de um dia do
 * período fica fora: aí é diferença de verdade.
 */
async function purchases(tx: DatabaseTransaction, query: RawTotalsQuery): Promise<RawTotals> {
  const ledger = await one(tx, sql`
    SELECT COALESCE(SUM(m.resulting_value_cents - m.previous_value_cents) FILTER (WHERE m.movement_type = 'purchase_receipt'), 0)::text AS received,
           COALESCE(SUM(m.previous_value_cents - m.resulting_value_cents) FILTER (WHERE m.movement_type = 'purchase_return'), 0)::text AS returned
      FROM public.inventory_stock_movements AS m
      LEFT JOIN public.purchase_receipts AS r ON m.movement_type = 'purchase_receipt' AND r.tenant_id = m.tenant_id AND r.company_id = m.company_id AND r.id::text = m.origin_id
      LEFT JOIN public.purchase_returns AS b ON m.movement_type = 'purchase_return' AND b.tenant_id = m.tenant_id AND b.company_id = m.company_id AND b.id::text = m.origin_id
     WHERE ${mine('m', query)} AND m.created_at >= ${starts(query)} - interval '1 day' AND m.created_at < ${ends(query)} + interval '1 day'
       AND ${during('COALESCE(r.confirmed_at, b.confirmed_at, m.created_at)', query)}
       AND m.movement_type IN ('purchase_receipt', 'purchase_return') AND m.origin_kind = m.movement_type`);
  const orders = await one(tx, sql`
    SELECT COUNT(*)::text AS issued, COALESCE(SUM(o.goods_cents), 0)::text AS goods
      FROM public.purchase_orders AS o
     WHERE ${mine('o', query)} AND ${during('o.approved_at', query)} AND (o.cancelled_at IS NULL OR o.cancelled_at >= ${ends(query)})`);
  const received = big(ledger.received);
  const returned = big(ledger.returned);
  return {
    entradasCents: safe(received), devolvidoCents: safe(returned), entradasLiquidasCents: safe(received - returned),
    pedidosEmitidos: int(orders.issued), valorPedidoCents: int(orders.goods),
  };
}

const COGS_OUTFLOWS = ['sale_output', 'pos_sale', 'service_order_consume'];
const COGS_RETURNS = ['sale_reversal', 'pos_reversal', 'service_order_reversal'];
const COGS_EVENTS = ['inventory.cogs.posted', 'inventory.service_order.consumed'];

/**
 * CMV só pelos eventos contábeis do estoque: o estorno vale quando o evento original é de CMV. Não passa pelos movimentos. O evento
 * gravado noutro fuso (a empresa trocou) tem o dia do fuso antigo: nele vale o instante da gravação (FIX-F6-W6).
 */
async function cogsByEvents(tx: DatabaseTransaction, query: RawTotalsQuery): Promise<bigint> {
  const row = await one(tx, sql`
    SELECT COALESCE(-SUM((line.item ->> 'amountCents')::bigint), 0)::text AS cogs
      FROM public.accounting_events AS e
      LEFT JOIN public.accounting_events AS original
        ON original.tenant_id = e.tenant_id AND original.company_id = e.company_id AND original.id = e.reversal_of
     CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(e.payload -> 'lines') AS line(item)
     WHERE ${mine('e', query)} AND e.source_domain = 'inventory'
       AND e.occurred_on BETWEEN ${query.from}::date - 1 AND ${query.to}::date + 1
       AND CASE WHEN e.timezone = ${query.timeZone} THEN ${onDays('e.occurred_on', query)} ELSE ${during('e.recorded_at', query)} END
       AND (e.event_type IN ${list(COGS_EVENTS)}
         OR (e.event_type = 'inventory.movement.reversed' AND original.event_type IN ${list(COGS_EVENTS)}))`);
  return big(row.cogs);
}

/**
 * O dia em que o financeiro lançou cada nota de devolução (`note_ref`, `day`), do começo do período em diante (o lançamento nunca é antes da nota): o do
 * evento contábil do abatimento ou a competência do crédito. Com o mês da nota fechado, é o dia do lançamento.
 */
const postedDays = (query: RawTotalsQuery): SQL => sql`(SELECT x.note_ref, MIN(x.day) AS day FROM (
      SELECT lower(e.payload -> 'refs' ->> 'fiscalDocumentId') AS note_ref, e.occurred_on AS day FROM public.accounting_events AS e
       WHERE ${mine('e', query)} AND e.source_domain = 'finance' AND e.event_type = 'finance.settlement.created' AND e.occurred_on >= ${query.from}::date
         AND e.payload -> 'refs' ->> 'origin' = 'devolucao' AND e.payload ->> 'direction' = 'receber'
      UNION ALL SELECT lower(d.origin_ref), d.competence_date FROM public.fin_documents AS d
       WHERE ${mine('d', query)} AND d.origin = 'nota_fiscal' AND d.direction = 'pagar' AND d.competence_date >= ${query.from}::date) AS x GROUP BY x.note_ref)`;

/** O que o cancelamento desfez no financeiro (`note`, `day`, `cents`), pelos eventos contábeis, das notas de `notes` (consulta de `note` em texto) do dia `since` em diante. */
const undoneEvents = (query: RawTotalsQuery, since: SQL, notes: SQL): SQL => sql`(SELECT r.note, r.day, SUM(r.cents) AS cents FROM (
      SELECT COALESCE(e.payload -> 'refs' ->> 'fiscalDocumentId', d.origin_ref) AS note, e.occurred_on AS day,
             (SELECT SUM((l.item ->> 'amountCents')::bigint) FROM pg_catalog.jsonb_array_elements(e.payload -> 'lines') AS l(item) WHERE l.item ->> 'basis' = 'competencia') AS cents
        FROM public.accounting_events AS e LEFT JOIN public.fin_documents AS d ON e.event_type = 'finance.installment.cancelled' AND ${mine('d', query)}
         AND d.id::text = e.payload -> 'refs' ->> 'documentId' AND d.origin = 'nota_fiscal' AND d.direction = 'pagar'
       WHERE ${mine('e', query)} AND e.source_domain = 'finance' AND e.occurred_on >= ${since}
         AND (e.event_type = 'finance.installment.cancelled' OR (e.payload -> 'refs' ->> 'origin' = 'devolucao'
           AND (e.event_type = 'finance.settlement.reversed' OR (e.event_type = 'finance.settlement.created' AND e.payload ->> 'direction' = 'pagar'))))) AS r
     WHERE r.cents <> 0 AND r.note IN (${notes}) GROUP BY r.note, r.day)`;

/**
 * O custo do que voltou ao estoque por nota de devolução (`cents`), no dia em que o financeiro lançou a nota, e de volta quando a nota é cancelada, no
 * dia em que o financeiro desfez. Parte das notas e dos eventos contábeis, como `returnedByNotes`; o relatório usa as linhas do razão. `n` = nota, `v` =
 * venda que continua valendo, `b` = volta que aponta uma saída, `u` = a saída que desfez a volta.
 */
const returnedCost = (query: RawTotalsQuery): SQL => sql`(WITH back AS MATERIALIZED (
      SELECT n.id::text AS note, n.fact_date, COALESCE(w.day, n.fact_date) AS day, b.id, b.resulting_value_cents - b.previous_value_cents AS cents, b.returned_movement_id, b.origin_id AS sale,
             n.canonical_status = 'cancelada' AS cancelled, u.created_at AS undone_at
        FROM public.fiscal_documents AS n LEFT JOIN ${postedDays(query)} AS w ON w.note_ref = n.id::text
        JOIN public.inventory_stock_movements AS b ON ${mine('b', query)} AND b.origin_kind = 'venda' AND b.movement_type = 'sale_reversal' AND b.returned_movement_id IS NOT NULL
         AND pg_catalog.split_part(b.effect_key, ':', 2) = n.origin_id
        JOIN public.sales_documents AS v ON ${mine('v', query)} AND v.id::text = b.origin_id AND v.status <> 'cancelada'
        LEFT JOIN public.inventory_stock_movements AS u ON ${mine('u', query)} AND u.reverses_movement_id = b.id
       WHERE n.tenant_key = ${query.tenantId} AND n.company_key = ${query.companyId} AND n.origin_kind = 'devolucao'
         AND n.canonical_status IN ('autorizada', 'cancelamento_pendente', 'cancelada')
    ), undone AS MATERIALIZED (
      SELECT x.note, x.day, x.cents, SUM(x.cents) OVER (PARTITION BY x.note ORDER BY x.day) AS upto, SUM(x.cents) OVER (PARTITION BY x.note) AS whole
        FROM ${undoneEvents(query, sql`(SELECT MIN(k.fact_date) FROM back AS k WHERE k.cancelled)`, sql`SELECT k.note FROM back AS k WHERE k.cancelled`)} AS x
    )
    SELECT b.returned_movement_id, b.sale, b.cents FROM back AS b WHERE ${onDays('b.day', query)}
    UNION ALL
    SELECT b.returned_movement_id, b.sale, -(ROUND(b.cents * x.upto / x.whole) - ROUND(b.cents * (x.upto - x.cents) / x.whole))::bigint
      FROM back AS b JOIN undone AS x ON x.note = b.note AND ${onDays('x.day', query)}
    UNION ALL
    SELECT b.returned_movement_id, b.sale, -b.cents FROM back AS b WHERE ${during('b.undone_at', query)} AND NOT EXISTS (SELECT 1 FROM undone AS x WHERE x.note = b.note))`;

/**
 * PEND-218: o custo das margens, VENDA POR VENDA: o que o razão baixou para aquela venda, menos o que voltou, pela corrente de saldo e em
 * qualquer data, posto no dia dela. A volta de mercadoria devolvida com nota é a exceção: segue os dias do financeiro (`returnedCost`). A peça da ordem de serviço vem do registro de peças da ordem. É regra própria (o relatório soma o valor do
 * movimento): custo contado em outro dia aparece como diferença. Por último, o que saiu no período sem venda nem ordem.
 */
async function costOfSales(tx: DatabaseTransaction, query: RawTotalsQuery): Promise<bigint> {
  const taken = (from: SQL, types: readonly string[], which: SQL): SQL => sql`COALESCE((SELECT SUM(m.previous_value_cents - m.resulting_value_cents) FROM ${from}
       WHERE ${mine('m', query)} AND m.location_id IS NOT NULL AND m.movement_type IN ${list(types)} AND ${which}), 0)`;
  const sale = sql`${mine('s', query)} AND s.kind = 'venda' AND ${onDays('s.issue_date', query)}`;
  const row = await one(tx, sql`
    SELECT (${taken(sql`public.sales_documents AS s JOIN public.inventory_stock_movements AS m ON m.origin_kind = 'venda' AND m.origin_id = s.id::text`, ['sale_output', 'sale_reversal'],
            sql`${sale} AND (s.status = 'cancelada' OR (m.returned_movement_id IS NULL AND (m.movement_type <> 'sale_output' OR m.reverses_movement_id IS NULL)))`)}
          - COALESCE((SELECT SUM(b.cents) FROM ${returnedCost(query)} AS b), 0)
          + ${taken(sql`public.sales_documents AS s JOIN public.service_order_part_movements AS w ON ${mine('w', query)} AND w.service_order_id = s.service_order_id JOIN public.inventory_stock_movements AS m ON m.id = w.movement_id`,
            ['service_order_consume', 'service_order_reversal'], sql`${sale} AND s.status = 'confirmada' AND s.deleted_at IS NULL`)}
          + ${taken(sql`public.pos_sales AS p JOIN public.inventory_stock_movements AS m ON m.sale_id = p.id`, ['pos_sale', 'pos_reversal'], sql`${mine('p', query)} AND ${onDays('p.business_date', query)}`)}
          + ${taken(sql`public.inventory_stock_movements AS m`, [...COGS_OUTFLOWS, ...COGS_RETURNS], sql`${during('m.created_at', query)} AND ${ofRegisteredSale(query)} IS NOT TRUE`)})::text AS cents`);
  return big(row.cents);
}

/** O texto como identificador, ou nada: assim a procura usa o índice da coluna, em vez de percorrer todas as linhas da empresa. */
const asId = (text: SQL): SQL => sql`CASE WHEN ${text} ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN (${text})::uuid END`;

/** O movimento `m` é de uma venda, de uma venda do caixa ou de uma peça de ordem registrada, de qualquer data e situação. */
function ofRegisteredSale(query: RawTotalsQuery): SQL {
  const till = (id: SQL): SQL => sql`EXISTS (SELECT 1 FROM public.pos_sales AS x WHERE ${mine('x', query)} AND x.id = ${id})`;
  return sql`((m.origin_kind = 'venda' AND EXISTS (SELECT 1 FROM public.sales_documents AS x WHERE ${mine('x', query)} AND x.kind = 'venda' AND x.id = ${asId(sql`m.origin_id`)}))
    OR ${till(sql`m.sale_id`)}
    OR (m.origin_kind = 'pdv_venda' AND m.sale_id IS NULL AND ${till(asId(sql`m.origin_id`))})
    OR EXISTS (SELECT 1 FROM public.service_order_part_movements AS x WHERE ${mine('x', query)} AND x.movement_id = m.id))`;
}

async function cogs(tx: DatabaseTransaction, query: RawTotalsQuery): Promise<RawTotals> {
  const ledger = await one(tx, sql`
    SELECT COALESCE(SUM(m.previous_value_cents - m.resulting_value_cents) FILTER (WHERE m.movement_type IN ${list(COGS_OUTFLOWS)}), 0)::text AS outflows,
           COALESCE(SUM(m.resulting_value_cents - m.previous_value_cents) FILTER (WHERE m.movement_type IN ${list(COGS_RETURNS)}), 0)::text AS returns
      FROM public.inventory_stock_movements AS m
     WHERE ${mine('m', query)} AND m.location_id IS NOT NULL AND ${during('m.created_at', query)}`);
  return { saidasCents: int(ledger.outflows), estornosCents: int(ledger.returns), cmvCents: safe(await cogsByEvents(tx, query)) };
}

/**
 * PEND-330: o custo do que ficou fora da venda por falta do custo de um componente do kit (`lacking`). Em Vendas, pela linha que cada saída guarda; no
 * caixa, pela parte que o kit tem na quantidade do produto na venda. E o que voltou dessas linhas nas notas de devolução do período.
 */
async function costLeftOut(tx: DatabaseTransaction, query: RawTotalsQuery): Promise<bigint> {
  const taken = (alias: string): SQL => sql`${sql.raw(alias)}.previous_value_cents - ${sql.raw(alias)}.resulting_value_cents`;
  const pieces = (await tx.execute(sql`
    WITH ${lackingInPeriod(query)},
    lines AS (SELECT p.id, i.id AS line, lower(i.product_id) AS product, i.kit_components AS kit, (i.quantity * 1000)::bigint AS milli FROM public.pos_sales AS p JOIN public.pos_sale_items AS i ON i.sale_id = p.id AND ${mine('i', query)}
               WHERE ${tillIn(query)} AND p.id::text IN (SELECT x.sale FROM lacking AS x)),
    asked AS (
      SELECT l.id, l.product, lower(k.part ->> 'productId') AS part, l.milli * (k.part ->> 'factor4')::bigint AS units FROM lines AS l CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(l.kit) AS k(part)
      UNION ALL SELECT l.id, l.product, l.product, l.milli * 10000 FROM lines AS l WHERE l.kit IS NULL AND l.product NOT IN (SELECT k.id::text FROM public.catalog_items AS k WHERE ${mine('k', query)} AND k.type = 'kit')
      UNION ALL SELECT l.id, l.product, COALESCE(kc.component_variant_id, kc.component_item_id)::text, l.milli * (kc.quantity * 10000)::bigint
        FROM lines AS l JOIN public.catalog_kit_components AS kc ON ${mine('kc', query)} AND kc.kit_item_id::text = l.product WHERE l.kit IS NULL)
    SELECT (SUM(${taken('m')}))::text AS cents, '1' AS part, '1' AS whole
      FROM lacking AS x JOIN public.sales_document_items AS i ON ${mine('i', query)} AND i.document_id::text = x.sale AND COALESCE(i.variant_id, i.item_id)::text = x.product
      JOIN public.inventory_stock_movements AS o ON ${mine('o', query)} AND o.origin_kind = 'venda' AND o.origin_id = x.sale AND o.movement_type = 'sale_output' AND o.location_id IS NOT NULL
       AND (o.origin_line_id = i.id::text OR o.origin_line_id LIKE i.id::text || ':%')
      JOIN public.inventory_stock_movements AS m ON ${mine('m', query)} AND m.origin_kind = 'venda' AND m.origin_id = x.sale AND (m.id = o.id OR m.reverses_movement_id = o.id)
    UNION ALL
    SELECT (SELECT SUM(${taken('m')}) FROM public.inventory_stock_movements AS m WHERE ${mine('m', query)} AND m.sale_id = a.id AND m.product_id::text = a.part AND m.location_id IS NOT NULL
              AND m.movement_type IN ('pos_sale', 'pos_reversal'))::text, a.apart::text, a.whole::text
      FROM (SELECT q.id, q.part, COALESCE(SUM(q.units) FILTER (WHERE EXISTS (SELECT 1 FROM lacking AS x WHERE x.sale = q.id::text AND x.product = q.product)), 0) AS apart, SUM(q.units) AS whole FROM asked AS q GROUP BY q.id, q.part) AS a
     WHERE a.apart > 0`)).rows as Row[];
  const back = await one(tx, sql`
    WITH back AS MATERIALIZED (SELECT b.* FROM ${returnedCost(query)} AS b),
    ${lackingOf(query, sql`SELECT DISTINCT v.id::text AS sale, v.id AS sale_id, v.service_order_id, COALESCE(i.variant_id, i.item_id)::text AS product, i.id::text AS line, FALSE AS till, NULL::jsonb AS kit
        FROM public.sales_documents AS v JOIN public.sales_document_items AS i ON i.document_id = v.id AND ${mine('i', query)}
       WHERE ${mine('v', query)} AND v.id::text IN (SELECT b.sale FROM back AS b) AND NOT ${isService(query, 'i.item_id::text')}`)}
    SELECT COALESCE(-SUM(b.cents), 0)::text AS cents
      FROM back AS b JOIN public.inventory_stock_movements AS o ON ${mine('o', query)} AND o.id = b.returned_movement_id
      JOIN public.sales_document_items AS i ON ${mine('i', query)} AND i.document_id::text = b.sale AND (o.origin_line_id = i.id::text OR o.origin_line_id LIKE i.id::text || ':%')
      JOIN lacking AS x ON x.sale = b.sale AND x.product = COALESCE(i.variant_id, i.item_id)::text`);
  return pieces.reduce((sum, row) => (row.cents === null ? sum : sum + divideRoundHalfEven(big(row.cents) * big(row.part), big(row.whole))), big(back.cents));
}

/** De Vendas, e não o espelho do caixa: a venda nascida de orçamento do caixa (PEND-278) tem a origem dele, mas não tem a marca do espelho. */
const OF_SALES = sql.raw(`(s.origin <> 'pdv' OR (s.source_document_id IS NOT NULL AND COALESCE(s.internal_notes, '') NOT LIKE '%"pdvSaleId"%'))`);

type SalesFacts = { salesCents: bigint; salesCount: bigint; posCents: bigint; posCount: bigint; chargedCents: bigint };

/** R27-B6: impostos cobrados do cliente, somados pelas LINHAS da última versão da composição (o relatório usa o cabeçalho). */
const collectedTaxes = (query: RawTotalsQuery, sales: SQL): SQL => sql`(SELECT COALESCE(SUM(l.cbs_cents + l.ibs_uf_cents + l.ibs_mun_cents + l.ipi_cents + l.icms_st_cents), 0)
     FROM public.fiscal_price_composition_lines AS l JOIN public.fiscal_price_compositions AS c ON c.id = l.composition_id AND ${mine('c', query)}
    WHERE ${mine('l', query)} AND ${sales}
      AND c.version = (SELECT MAX(o.version) FROM public.fiscal_price_compositions AS o WHERE ${mine('o', query)} AND o.origin_kind = c.origin_kind AND o.origin_id = c.origin_id))`;

/** Vendas confirmadas sem o espelho do caixa + vendas do caixa (com ou sem espelho), pelo dia da empresa. */
async function salesFacts(tx: DatabaseTransaction, query: RawTotalsQuery): Promise<SalesFacts> {
  const confirmed = sql`${mine('s', query)} AND s.kind = 'venda' AND s.status = 'confirmada' AND s.deleted_at IS NULL AND ${OF_SALES} AND ${onDays('s.issue_date', query)}`;
  const till = sql`${mine('p', query)} AND p.status <> 'cancelada' AND p.deleted_at IS NULL AND ${onDays('p.business_date', query)}`;
  const row = await one(tx, sql`
    SELECT ${collectedTaxes(query, sql`c.sales_document_id IN (SELECT s.id FROM public.sales_documents AS s WHERE ${confirmed})`)}::text AS sales_taxes,
           ${collectedTaxes(query, sql`c.pos_sale_id IN (SELECT p.id FROM public.pos_sales AS p WHERE ${till})`)}::text AS pos_taxes,
           (SELECT COUNT(*) FROM public.sales_documents AS s WHERE ${mine('s', query)} AND s.kind = 'venda' AND s.status = 'confirmada'
              AND s.deleted_at IS NULL AND ${OF_SALES} AND ${onDays('s.issue_date', query)})::text AS sales_count,
           (SELECT COALESCE(SUM((s.total * 100)::bigint), 0) FROM public.sales_documents AS s WHERE ${mine('s', query)} AND s.kind = 'venda'
              AND s.status = 'confirmada' AND s.deleted_at IS NULL AND ${OF_SALES} AND ${onDays('s.issue_date', query)})::text AS sales_cents,
           (SELECT COUNT(*) FROM public.pos_sales AS p WHERE ${mine('p', query)} AND p.status <> 'cancelada' AND p.deleted_at IS NULL
              AND ${onDays('p.business_date', query)})::text AS pos_count,
           (SELECT COALESCE(SUM(p.total_cents), 0) FROM public.pos_sales AS p WHERE ${mine('p', query)} AND p.status <> 'cancelada'
              AND p.deleted_at IS NULL AND ${onDays('p.business_date', query)})::text AS pos_cents`);
  return { salesCents: big(row.sales_cents) - big(row.sales_taxes), salesCount: big(row.sales_count), posCents: big(row.pos_cents) - big(row.pos_taxes), posCount: big(row.pos_count),
    chargedCents: big(row.sales_cents) + big(row.pos_cents) };
}

/**
 * PEND-218: `lacking` (venda, produto) = falta custo a algum produto da linha? A saída tem custo quando baixou o valor do estoque, pela corrente
 * de saldo. Do kit, os produtos da época da venda: no caixa, a composição gravada (sem ela, a de hoje); em Vendas, o que saiu pela linha ou ficou sem mexer
 * por decisão da pessoa, e sem nada disso falta o próprio kit. `sold` traz as linhas a olhar: sale, sale_id, service_order_id, product, line, till (caixa), kit. Tudo por conjunto, com uma leitura do razão: linha a linha, o mês
 * com dezenas de milhares de vendas não terminava.
 */
function lackingOf(query: RawTotalsQuery, sold: SQL): SQL {
  const costed = sql`${mine('m', query)} AND m.location_id IS NOT NULL AND m.previous_value_cents > m.resulting_value_cents AND m.reverses_movement_id IS NULL AND m.movement_type IN ${list(COGS_OUTFLOWS)}`;
  return sql`sold AS MATERIALIZED (${sold}),
    kits AS MATERIALIZED (SELECT d.* FROM sold AS d WHERE d.product IN (SELECT k.id::text FROM public.catalog_items AS k WHERE ${mine('k', query)} AND k.type = 'kit')),
    today AS MATERIALIZED (SELECT kc.kit_item_id::text AS kit, COALESCE(kc.component_variant_id, kc.component_item_id)::text AS part FROM public.catalog_kit_components AS kc
        JOIN public.catalog_items AS k ON ${mine('k', query)} AND k.id = kc.component_item_id AND k.type = 'produto' WHERE ${mine('kc', query)}),
    settled AS MATERIALIZED (
      SELECT d.line, m.product_id::text AS part FROM kits AS d JOIN public.inventory_stock_movements AS m ON ${mine('m', query)} AND m.origin_kind = 'venda' AND m.origin_id = d.sale
         AND m.movement_type = 'sale_output' AND m.location_id IS NOT NULL AND m.reverses_movement_id IS NULL AND (m.origin_line_id = d.line OR m.origin_line_id LIKE d.line || ':%') WHERE NOT d.till
      UNION SELECT d.line, substring(x.kept FROM 38) FROM kits AS d JOIN public.sales_document_events AS e ON ${mine('e', query)} AND e.document_id = d.sale_id
       CROSS JOIN LATERAL pg_catalog.unnest(e.kept_lines) AS x(kept) WHERE NOT d.till AND x.kept LIKE d.line || ':%'),
    needed AS (
      SELECT d.sale, d.product, d.product AS part FROM sold AS d WHERE d.kit IS NULL AND NOT EXISTS (SELECT 1 FROM kits AS k WHERE k.line = d.line)
      UNION ALL SELECT d.sale, d.product, lower(x.part ->> 'productId') FROM sold AS d CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(d.kit) AS x(part)
      UNION ALL SELECT d.sale, d.product, t.part FROM kits AS d JOIN today AS t ON t.kit = d.product WHERE d.till AND d.kit IS NULL
      UNION ALL SELECT d.sale, d.product, x.part FROM kits AS d JOIN settled AS x ON x.line = d.line
      UNION ALL SELECT d.sale, d.product, d.product FROM kits AS d WHERE NOT d.till AND NOT EXISTS (SELECT 1 FROM settled AS x WHERE x.line = d.line) AND d.product IN (SELECT t.kit FROM today AS t)),
    costed AS (
      SELECT m.origin_id AS sale, m.product_id::text AS part FROM public.inventory_stock_movements AS m WHERE ${costed} AND m.origin_kind IN ('venda', 'pdv_venda') AND m.origin_id IN (SELECT d.sale FROM sold AS d)
      UNION ALL SELECT m.sale_id::text, m.product_id::text FROM public.inventory_stock_movements AS m WHERE ${costed} AND m.sale_id IN (SELECT d.sale_id FROM sold AS d)
      UNION ALL SELECT o.sale, w.product_id::text FROM (SELECT DISTINCT d.sale, d.service_order_id FROM sold AS d WHERE d.service_order_id IS NOT NULL) AS o
        JOIN public.service_order_part_movements AS w ON ${mine('w', query)} AND w.service_order_id = o.service_order_id JOIN public.inventory_stock_movements AS m ON m.id = w.movement_id AND ${costed}),
    loose AS MATERIALIZED (SELECT DISTINCT m.product_id::text AS part FROM public.inventory_stock_movements AS m WHERE ${costed} AND ${during('m.created_at', query)} AND ${ofRegisteredSale(query)} IS NOT TRUE),
    lacking AS MATERIALIZED (
      SELECT DISTINCT g.sale, p.product
        FROM (SELECT u.sale, u.part, pg_catalog.array_agg(DISTINCT u.product) AS products
                FROM (SELECT n.sale, n.part, n.product FROM needed AS n UNION ALL SELECT c.sale, c.part, NULL FROM costed AS c) AS u
               GROUP BY u.sale, u.part HAVING bool_and(u.product IS NOT NULL)) AS g CROSS JOIN LATERAL pg_catalog.unnest(g.products) AS p(product)
       WHERE g.part NOT IN (SELECT f.part FROM loose AS f))`;
}

/** O item é serviço, ou opção de um serviço? */
const isService = (query: RawTotalsQuery, item: string): SQL => sql`(lower(${sql.raw(item)}) IN (SELECT k.id::text FROM public.catalog_items AS k WHERE ${mine('k', query)} AND k.type = 'servico'
     UNION ALL SELECT v.id::text FROM public.catalog_item_variants AS v JOIN public.catalog_items AS k ON k.id = v.item_id AND ${mine('k', query)} AND k.type = 'servico' WHERE ${mine('v', query)}))`;
const confirmedIn = (query: RawTotalsQuery): SQL => sql`${mine('s', query)} AND s.kind = 'venda' AND s.status = 'confirmada' AND s.deleted_at IS NULL AND ${OF_SALES} AND ${onDays('s.issue_date', query)}`;
const tillIn = (query: RawTotalsQuery): SQL => sql`${mine('p', query)} AND p.status <> 'cancelada' AND p.deleted_at IS NULL AND ${onDays('p.business_date', query)}`;

/** `lacking` das vendas do período que contam no faturamento, sem os serviços. */
const lackingInPeriod = (query: RawTotalsQuery): SQL => lackingOf(query, sql`
      SELECT s.id::text AS sale, s.id AS sale_id, s.service_order_id, COALESCE(i.variant_id, i.item_id)::text AS product, i.id::text AS line, FALSE AS till, NULL::jsonb AS kit
        FROM public.sales_documents AS s JOIN public.sales_document_items AS i ON i.document_id = s.id AND ${mine('i', query)} WHERE ${confirmedIn(query)} AND NOT ${isService(query, 'i.item_id::text')}
      UNION ALL SELECT p.id::text, p.id, NULL::uuid, lower(i.product_id), i.id::text, TRUE, i.kit_components
        FROM public.pos_sales AS p JOIN public.pos_sale_items AS i ON i.sale_id = p.id AND ${mine('i', query)} WHERE ${tillIn(query)} AND NOT ${isService(query, 'i.product_id')}`);

/**
 * PEND-218: a mercadoria vendida (sem a que não tem custo lançado), por outro caminho que o relatório. Em Vendas, linha a linha dos itens que não são serviço. No caixa, o
 * líquido das vendas menos a parte de cada serviço (e do item sem custo), refeita venda a venda (a linha arredondada, menos o rateio do desconto da venda).
 */
async function goodsSold(tx: DatabaseTransaction, query: RawTotalsQuery, posCents: bigint): Promise<{ cents: bigint; uncosted: bigint; withoutCost: boolean }> {
  const latest = sql`c.version = (SELECT MAX(o.version) FROM public.fiscal_price_compositions AS o WHERE ${mine('o', query)} AND o.origin_kind = c.origin_kind AND o.origin_id = c.origin_id)`;
  const lines = sql`public.fiscal_price_composition_lines AS l JOIN public.fiscal_price_compositions AS c ON c.id = l.composition_id AND ${mine('c', query)} AND ${latest}`;
  const lacks = (sale: SQL, product: SQL): SQL => sql`LEFT JOIN lacking AS x ON x.sale = ${sale} AND x.product = ${product}`;
  // Um comando só: `lacking` é a parte cara e serve às três somas e ao aviso.
  const row = await one(tx, sql`
    WITH ${lackingInPeriod(query)}
    SELECT EXISTS (SELECT 1 FROM lacking) AS without_cost,
      (SELECT pg_catalog.json_build_array(COALESCE(SUM(line.cents) FILTER (WHERE NOT line.lacks), 0)::text, COALESCE(SUM(line.cents) FILTER (WHERE line.lacks), 0)::text)
         FROM (SELECT x.sale IS NOT NULL AS lacks, COALESCE((SELECT l.product_cents - l.discount_cents FROM ${lines} WHERE ${mine('l', query)} AND c.sales_document_id = s.id AND l.item_id = i.id::text),
                      ((i.line_total - i.allocated_discount) * 100)::bigint) AS cents
                 FROM public.sales_documents AS s JOIN public.sales_document_items AS i ON i.document_id = s.id AND ${mine('i', query)} ${lacks(sql`s.id::text`, sql`COALESCE(i.variant_id, i.item_id)::text`)}
                WHERE ${confirmedIn(query)} AND NOT ${isService(query, 'i.item_id::text')}) AS line) AS documents,
      (SELECT pg_catalog.json_build_array(COALESCE(SUM(l.cbs_cents + l.ibs_uf_cents + l.ibs_mun_cents + l.ipi_cents + l.icms_st_cents), 0)::text,
              COALESCE(SUM(l.cbs_cents + l.ibs_uf_cents + l.ibs_mun_cents + l.ipi_cents + l.icms_st_cents) FILTER (WHERE x.sale IS NOT NULL), 0)::text)
         FROM ${lines} JOIN public.sales_document_items AS i ON i.id::text = l.item_id AND ${mine('i', query)} ${lacks(sql`c.pos_sale_id::text`, sql`COALESCE(i.variant_id, i.item_id)::text`)}
        WHERE ${mine('l', query)} AND c.pos_sale_id IN (SELECT p.id FROM public.pos_sales AS p WHERE ${tillIn(query)})
          AND (x.sale IS NOT NULL OR ${isService(query, 'i.item_id::text')})) AS taxes,
      (SELECT COALESCE(pg_catalog.json_agg(pg_catalog.to_json(line) ORDER BY line.sale_id, line.created_at, line.id), '[]'::json)
         FROM (SELECT line.*, bool_or(line.service) OVER (PARTITION BY line.sale_id) AS mixed
                 FROM (SELECT p.id::text AS sale_id, p.discount_cents::text AS sale_discount, (i.quantity * 1000)::bigint::text AS milli, i.unit_price_cents::text AS price, i.discount_cents::text AS discount,
                              (x.sale IS NOT NULL OR ${isService(query, 'i.product_id')}) AS service, x.sale IS NOT NULL AS lacks, i.created_at, i.id
                         FROM public.pos_sales AS p JOIN public.pos_sale_items AS i ON i.sale_id = p.id AND ${mine('i', query)} ${lacks(sql`p.id::text`, sql`lower(i.product_id)`)} WHERE ${tillIn(query)}) AS line) AS line
        WHERE line.mixed) AS rows`);
  const rows = row.rows as Row[];
  const sales = new Map<string, Row[]>();
  for (const row of rows) sales.set(String(row.sale_id), [...sales.get(String(row.sale_id)) ?? [], row]);
  const [documents, uncostedDocuments] = row.documents as [string, string];
  const [taxes, uncostedTaxes] = row.taxes as [string, string];
  let serviceCents = -big(taxes);
  let uncosted = big(uncostedDocuments) - big(uncostedTaxes);
  for (const items of sales.values()) {
    const values = items.map((item) => safe(divideRoundHalfEven(big(item.milli) * big(item.price), 1000n) - big(item.discount)));
    const shares = allocateProportionally(safe(big(items[0]!.sale_discount)), values.map((value) => Math.max(value, 0)));
    items.forEach((item, index) => {
      const net = BigInt(values[index]! - shares[index]!);
      if (item.service === true) serviceCents += net;
      if (item.lacks === true) uncosted += net;
    });
  }
  return { cents: big(documents) + posCents - serviceCents, uncosted, withoutCost: row.without_cost === true };
}

/**
 * Devoluções de venda pelas NOTAS (FIX-REV-A, R-F6-61): o relatório soma as linhas do razão financeiro; aqui vale o valor da nota,
 * no dia em que o financeiro lançou a nota (`postedDays`; sem lançamento, o do fato), menos o imposto cobrado do cliente (R27-B6: CBS e IBS sempre; IPI e ICMS-ST, pelo cálculo da nota, quando a venda os separou). Só nota de devolução com venda registrada e não cancelada. A nota emitida pelo espelho do caixa segue a venda espelhada.
 * R27 DIN-1: nota de devolução cancelada volta, no dia em que foi desfeita, pelos eventos contábeis do financeiro (nunca pelo razão).
 */
async function returnedByNotes(tx: DatabaseTransaction, query: RawTotalsQuery): Promise<{ cents: bigint; goods: ReadonlyArray<{ note: string; net: bigint; cents: bigint }> }> {
  const rows = (await tx.execute(sql`
    WITH reverted AS (
      SELECT e.occurred_on, e.payload, e.event_type,
             (SELECT COALESCE(SUM((l.item ->> 'amountCents')::bigint), 0) FROM pg_catalog.jsonb_array_elements(e.payload -> 'lines') AS l(item) WHERE l.item ->> 'basis' = 'competencia') AS cents,
             (SELECT COALESCE(SUM((l.item ->> 'amountCents')::bigint), 0) FROM pg_catalog.jsonb_array_elements(e.payload -> 'lines') AS l(item)
                JOIN public.fin_categories AS c ON c.id::text = lower(l.item ->> 'categoryId') AND ${mine('c', query)}
               WHERE l.item ->> 'basis' = 'competencia' AND c.system_key IN ('cbs_ibs_cobrados', 'cbs_ibs_recolhidos')) AS cbs_ibs,
             (SELECT COALESCE(SUM((l.item ->> 'amountCents')::bigint), 0) FROM pg_catalog.jsonb_array_elements(e.payload -> 'lines') AS l(item)
                JOIN public.fin_categories AS c ON c.id::text = lower(l.item ->> 'categoryId') AND ${mine('c', query)}
               WHERE l.item ->> 'basis' = 'competencia' AND c.system_key IN ('ipi_st_cobrados', 'ipi_st_recolhidos')) AS ipi_st
        FROM public.accounting_events AS e
       WHERE ${mine('e', query)} AND e.source_domain = 'finance' AND ${onDays('e.occurred_on', query)}
         AND e.event_type IN ('finance.settlement.reversed', 'finance.settlement.created', 'finance.installment.cancelled')
    ), moves AS (
      SELECT f.id AS note_id, COALESCE(f.payable_cents, f.document_cents) AS cents, COALESCE(f.payable_cents, f.document_cents) - f.document_cents AS cbs_ibs,
             (SELECT COALESCE(SUM((t.line ->> 'amountCents')::bigint), 0) FROM public.fiscal_tax_calculations AS k CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(k.result -> 'items') AS i(item)
               CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(i.item -> 'taxes') AS t(line)
               WHERE k.id = f.calculation_id AND ${mine('k', query)} AND t.line ->> 'taxKind' IN ('ipi', 'icms_st') AND (t.line ->> 'informative') IS DISTINCT FROM 'true') AS ipi_st
        FROM public.fiscal_documents AS f LEFT JOIN ${postedDays(query)} AS w ON w.note_ref = f.id::text
       WHERE f.tenant_key = ${query.tenantId} AND f.company_key = ${query.companyId} AND f.origin_kind = 'devolucao'
         AND f.canonical_status IN ('autorizada', 'cancelamento_pendente', 'cancelada') AND ${onDays('COALESCE(w.day, f.fact_date)', query)}
      UNION ALL
      SELECT f.id, -r.cents, -r.cbs_ibs, -r.ipi_st FROM reverted AS r
        JOIN public.fiscal_documents AS f ON f.id::text = r.payload -> 'refs' ->> 'fiscalDocumentId' AND f.tenant_key = ${query.tenantId} AND f.company_key = ${query.companyId}
       WHERE f.origin_kind = 'devolucao' AND f.canonical_status = 'cancelada' AND r.payload -> 'refs' ->> 'origin' = 'devolucao'
         AND (r.event_type = 'finance.settlement.reversed' OR (r.event_type = 'finance.settlement.created' AND r.payload ->> 'direction' = 'pagar'))
      UNION ALL
      SELECT f.id, -r.cents, -r.cbs_ibs, -r.ipi_st FROM reverted AS r
        JOIN public.fin_documents AS d ON ${mine('d', query)} AND d.id::text = r.payload -> 'refs' ->> 'documentId' AND d.origin = 'nota_fiscal' AND d.direction = 'pagar'
        JOIN public.fiscal_documents AS f ON f.id::text = d.origin_ref AND f.tenant_key = ${query.tenantId} AND f.company_key = ${query.companyId}
       WHERE f.origin_kind = 'devolucao' AND f.canonical_status = 'cancelada' AND r.event_type = 'finance.installment.cancelled'
    )
    SELECT n.id::text AS note, SUM(m.cents - CASE WHEN sold.other THEN m.ipi_st ELSE 0 END - m.cbs_ibs)::text AS cents, SUM(m.cents - m.ipi_st - m.cbs_ibs)::text AS net, note.extras::text AS extras, (n.document_cents - note.ipi_st)::text AS note_cents
      FROM moves AS m
      JOIN public.fiscal_documents AS n ON n.id = m.note_id AND n.tenant_key = ${query.tenantId} AND n.company_key = ${query.companyId}
      JOIN public.fiscal_documents AS o ON o.id = n.referenced_document_id AND o.tenant_key = n.tenant_key AND o.company_key = n.company_key
     CROSS JOIN LATERAL (SELECT COALESCE(SUM(part.cents) FILTER (WHERE part.kind = 'extra'), 0) AS extras, COALESCE(SUM(part.cents) FILTER (WHERE part.kind = 'ipi_st'), 0) AS ipi_st
        FROM public.fiscal_tax_calculations AS k CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(k.result -> 'items') AS i(item)
       CROSS JOIN LATERAL (SELECT 'extra' AS kind, value::bigint AS cents FROM pg_catalog.jsonb_each_text(COALESCE(i.item -> 'allocated', '{}'::jsonb)) WHERE key <> 'discountCents'
         UNION ALL SELECT 'ipi_st', (t.line ->> 'amountCents')::bigint FROM pg_catalog.jsonb_array_elements(COALESCE(i.item -> 'taxes', '[]'::jsonb)) AS t(line)
          WHERE t.line ->> 'taxKind' IN ('ipi', 'icms_st') AND (t.line ->> 'informative') IS DISTINCT FROM 'true') AS part
       WHERE k.id = n.calculation_id AND ${mine('k', query)}) AS note
     CROSS JOIN LATERAL (SELECT COALESCE(bool_or(v.taxes_on_top_cents > 0 OR EXISTS (SELECT 1 FROM public.fin_documents AS x WHERE ${mine('x', query)} AND x.status = 'ativo' AND x.idempotency_key = 'venda-tributos:' || v.id::text)), FALSE) AS other
        FROM public.sales_documents AS v WHERE ${mine('v', query)} AND (v.id::text = lower(o.origin_id)
          OR v.id IN (SELECT l.sales_document_id FROM public.fiscal_document_origins AS l WHERE l.fiscal_document_id = o.id))) AS sold
     WHERE n.environment <> 'homologacao'
       AND (EXISTS (SELECT 1 FROM public.sales_documents AS s WHERE ${mine('s', query)} AND s.kind = 'venda' AND s.status = 'confirmada' AND s.deleted_at IS NULL
                      AND (s.id::text = lower(o.origin_id)
                        OR s.id IN (SELECT l.sales_document_id FROM public.fiscal_document_origins AS l WHERE l.fiscal_document_id = o.id)))
         OR EXISTS (SELECT 1 FROM public.pos_sales AS p WHERE ${mine('p', query)} AND p.status <> 'cancelada' AND p.deleted_at IS NULL
                      AND (p.id::text = lower(o.origin_id)
                        OR p.id IN (SELECT l.pos_sale_id FROM public.fiscal_document_origins AS l WHERE l.fiscal_document_id = o.id))))
     GROUP BY n.id, n.document_cents, note.extras, note.ipi_st`)).rows as Row[];
  return rows.reduce<{ cents: bigint; goods: Array<{ note: string; net: bigint; cents: bigint }> }>((sum, row) => {
    // PEND-218: a mercadoria que voltou é o valor da nota sem tributo e sem o frete e as despesas dela (na nota desfeita em parte, a mesma proporção).
    const [net, note] = [big(row.net), big(row.note_cents)];
    return { cents: sum.cents + big(row.cents), goods: [...sum.goods, { note: String(row.note), net, cents: net - (note === 0n ? 0n : divideRoundHalfEven(net * big(row.extras), note)) }] };
  }, { cents: 0n, goods: [] });
}

/**
 * PEND-218: a mercadoria devolvida que conta na margem. O que voltou de item sem custo lançado não desconta (a venda dele não entrou). Pesam as
 * linhas do pedido de devolução, item a item da venda; pedido que não cita os itens dela pesa por toda a mercadoria.
 */
async function returnedGoods(tx: DatabaseTransaction, query: RawTotalsQuery, notes: ReadonlyArray<{ note: string; cents: bigint }>): Promise<{ goods: bigint; uncosted: bigint }> {
  let total = 0n;
  let uncosted = 0n;
  for (const { note, cents: back } of notes) {
    const sale = sql`COALESCE(link.pos_sale_id::text, CASE WHEN o.origin_kind = 'pdv' THEN lower(o.origin_id) END, lower(substring(v.internal_notes from '"pdvSaleId"\\s*:\\s*"([0-9a-fA-F-]{36})"')), v.id::text)`;
    const from = sql`public.fiscal_documents AS n
        JOIN public.fiscal_documents AS o ON o.id = n.referenced_document_id AND o.tenant_key = n.tenant_key AND o.company_key = n.company_key
        LEFT JOIN public.fiscal_document_origins AS link ON link.fiscal_document_id = o.id
        JOIN public.sales_documents AS v ON ${mine('v', query)} AND v.id::text = COALESCE(link.sales_document_id::text, CASE WHEN o.origin_kind = 'venda' THEN lower(o.origin_id) END)
        JOIN public.sales_document_items AS i ON i.document_id = v.id AND ${mine('i', query)}`;
    const which = sql`n.id = ${note}::uuid AND n.tenant_key = ${query.tenantId} AND n.company_key = ${query.companyId}
         AND NOT EXISTS (SELECT 1 FROM public.catalog_items AS k WHERE ${mine('k', query)} AND k.id = i.item_id AND k.type = 'servico')`;
    const sold = sql`SELECT d.*, d.sale <> d.document AS till, (SELECT p.kit_components FROM public.pos_sale_items AS p WHERE ${mine('p', query)} AND p.sale_id = d.sale_id AND lower(p.product_id) = d.product
          ORDER BY p.kit_components IS NULL, p.id LIMIT 1) AS kit
        FROM (SELECT ${sale} AS sale, ${asId(sale)} AS sale_id, v.id::text AS document, v.service_order_id, COALESCE(i.variant_id, i.item_id)::text AS product, i.id::text AS line FROM ${from} WHERE ${which}) AS d`;
    const lines = (await tx.execute(sql`
      WITH ${lackingOf(query, sold)}
      SELECT COALESCE((SELECT (l.product_cents - l.discount_cents)::numeric FROM public.fiscal_price_composition_lines AS l JOIN public.fiscal_price_compositions AS c ON c.id = l.composition_id AND ${mine('c', query)}
                        WHERE ${mine('l', query)} AND c.sales_document_id = v.id AND l.item_id = i.id::text ORDER BY c.version DESC LIMIT 1), (i.line_total - i.allocated_discount) * 100)::bigint::text AS cents,
             (i.quantity * 10000)::bigint::text AS sold, (SELECT (SUM((a.line ->> 'quantity')::numeric) * 10000)::bigint::text FROM public.fiscal_return_requests AS q CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(q.lines) AS a(line)
               WHERE q.tenant_id = n.tenant_id AND q.company_id = n.company_id AND q.id::text = n.origin_id AND a.line ->> 'itemId' = i.id::text) AS returned,
             (x.sale IS NOT NULL) AS lacks
        FROM ${from} LEFT JOIN lacking AS x ON x.sale = ${sale} AND x.product = COALESCE(i.variant_id, i.item_id)::text
       WHERE ${which}`)).rows as Row[];
    const cited = lines.some((line) => line.returned !== null);
    // Pesos em milionésimos de centavo: a divisão pela quantidade vendida não perde nada que apareça no centavo.
    const weightOf = (line: Row): bigint => (cited ? (big(line.sold) === 0n ? 0n : big(line.cents) * big(line.returned ?? 0) * 1_000_000n / big(line.sold)) : big(line.cents) * 1_000_000n);
    const [whole, without] = [lines, lines.filter((line) => line.lacks === true)].map((some) => some.reduce((sum, line) => sum + weightOf(line), 0n)) as [bigint, bigint];
    const apart = whole > 0n ? divideRoundHalfEven(back * without, whole) : 0n;
    total += back - apart;
    uncosted += apart;
  }
  return { goods: total, uncosted };
}

async function sales(tx: DatabaseTransaction, query: RawTotalsQuery): Promise<RawTotals> {
  const facts = await salesFacts(tx, query);
  const { cents: returned } = await returnedByNotes(tx, query);
  return {
    devolucoesCents: safe(returned), faturamentoLiquidoCents: safe(facts.salesCents + facts.posCents - returned),
    faturamentoCents: safe(facts.salesCents + facts.posCents), totalCobradoCents: safe(facts.chargedCents), vendas: safe(facts.salesCount + facts.posCount),
    faturamentoVendasCents: safe(facts.salesCents), vendasVendas: safe(facts.salesCount),
    faturamentoPdvCents: safe(facts.posCents), vendasPdv: safe(facts.posCount),
  };
}

/** Contratos: faturado pelo rateio dos títulos das vendas de contrato; ativos e encerrados pelas datas do contrato. */
async function contracts(tx: DatabaseTransaction, query: RawTotalsQuery): Promise<RawTotals> {
  const billed = await one(tx, sql`
    SELECT COALESCE(SUM(a.amount_cents), 0)::text AS cents
      FROM public.sales_contract_billings AS b
      JOIN public.sales_contracts AS c ON c.tenant_id = b.tenant_id AND c.company_id = b.company_id AND c.id = b.contract_id
      JOIN public.fin_documents AS d ON d.tenant_id = b.tenant_id AND d.company_id = b.company_id AND d.origin = 'contrato'
       AND d.direction = 'receber' AND d.origin_ref = b.sales_document_id::text
      JOIN public.fin_allocations AS a ON a.tenant_id = d.tenant_id AND a.company_id = d.company_id AND a.document_id = d.id
     WHERE ${mine('b', query)} AND d.status <> 'cancelado' AND c.deleted_at IS NULL
       AND b.competence BETWEEN ${query.from.slice(0, 7)} AND ${query.to.slice(0, 7)}`);
  const position = await one(tx, sql`
    SELECT COUNT(*) FILTER (WHERE c.start_date <= ${query.to}::date AND (c.activated_at IS NULL OR c.activated_at < ${ends(query)})
              AND (c.ended_on IS NULL OR c.ended_on > ${query.to}::date)
              AND (c.status <> 'suspenso' OR c.suspended_at >= ${ends(query)}))::text AS active,
           COUNT(*) FILTER (WHERE ${onDays('c.ended_on', query)})::text AS ended
      FROM public.sales_contracts AS c
     WHERE ${mine('c', query)} AND c.deleted_at IS NULL AND c.status <> 'rascunho'`);
  return { faturadoCents: int(billed.cents), contratosAtivos: int(position.active), contratosCancelados: int(position.ended) };
}

/** Σ do razão financeiro nas categorias que entram no resultado, na base pedida. */
function ledgerResult(query: RawTotalsQuery, basis: 'competencia' | 'caixa', amount: SQL, condition: SQL = sql`TRUE`): SQL {
  return sql`SELECT COALESCE(SUM(${amount}), 0)::text FROM public.fin_ledger_entries AS e
    JOIN public.fin_categories AS c ON c.tenant_id = e.tenant_id AND c.company_id = e.company_id AND c.id = e.category_id
    LEFT JOIN public.fin_category_closed_groups AS v ON v.tenant_id = e.tenant_id AND v.company_id = e.company_id AND v.category_id = e.category_id
     AND e.competence > v.after_month AND e.competence <= v.through_month
    WHERE ${mine('e', query)} AND e.basis = ${basis} AND ${onDays('e.entry_date', query)} AND ${condition}`;
}
/** O grupo que valia no mês do lançamento: o guardado na troca com mês fechado, ou o atual (R-DIN-05). */
const GROUP = sql`COALESCE(v.dre_group, c.dre_group)`;
const IN_RESULT = sql`${GROUP} NOT IN ('investimentos', 'retiradas', 'tributos_cobrados')`;

async function incomeByCompetence(tx: DatabaseTransaction, query: RawTotalsQuery): Promise<RawTotals> {
  const row = await one(tx, sql`SELECT (${ledgerResult(query, 'competencia', sql`e.amount_cents`, IN_RESULT)}) AS result`);
  // Receita bruta segue a linha do modelo padrão que vale em cada mês (o guardado com o mês fechado, o atual ou o do código): os grupos dela, sem as
  // categorias que o mesmo modelo põe em outra linha.
  const revenue = await one(tx, sql`
    WITH models AS (
      SELECT m.month, COALESCE(
               (SELECT h.lines FROM public.fin_dre_closed_layouts AS h WHERE ${mine('h', query)} AND h.was_default AND m.month > h.after_month AND m.month <= h.through_month),
               (SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('kind', l.kind, 'dreGroups', l.dre_groups, 'categoryIds', l.category_ids) ORDER BY l."position")
                                  FILTER (WHERE l.id IS NOT NULL), '[]'::jsonb)
                  FROM public.fin_dre_layouts AS y
                  LEFT JOIN public.fin_dre_lines AS l ON l.tenant_id = y.tenant_id AND l.company_id = y.company_id AND l.layout_id = y.id
                 WHERE ${mine('y', query)} AND y.is_default GROUP BY y.id),
               '[{"kind": "grupos", "dreGroups": ["receita_bruta"]}]'::jsonb) AS lines
        FROM (SELECT pg_catalog.to_char(day, 'YYYY-MM') AS month
                FROM pg_catalog.generate_series(pg_catalog.date_trunc('month', ${query.from}::timestamp), ${query.to}::timestamp, interval '1 month') AS day) AS m
    ), revenue AS (
      SELECT m.month, m.lines, (SELECT x.line -> 'dreGroups' FROM pg_catalog.jsonb_array_elements(m.lines) WITH ORDINALITY AS x(line, at)
                                 WHERE x.line ->> 'kind' = 'grupos' AND x.line -> 'dreGroups' @> '["receita_bruta"]'::jsonb ORDER BY x.at LIMIT 1) AS groups
        FROM models AS m
    )
    SELECT (SELECT COUNT(r.groups) FROM revenue AS r)::text AS months,
           (${ledgerResult(query, 'competencia', sql`e.amount_cents`, sql`EXISTS (SELECT 1 FROM revenue AS r
             WHERE r.month = e.competence AND r.groups @> pg_catalog.to_jsonb(${GROUP}::text)
               AND NOT EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(r.lines) AS o(line)
                                WHERE o.line ->> 'kind' = 'categorias' AND o.line -> 'categoryIds' @> pg_catalog.to_jsonb(c.id::text)))`)}) AS cents`);
  return { dre_resultado: safe(big(row.result) - await missingSaleTaxes(tx, query)), dre_receita_bruta: int(revenue.months) === 0 ? null : int(revenue.cents) };
}

/** Entre um mês e outro: o imposto que nenhuma guia cobriu e o crédito que sobrou. Um não apaga o outro: a guia devida é paga mesmo no mês só de compras. */
export interface OpenTaxes { unpaid: bigint; credit: bigint }
export const NO_OPEN_TAXES: OpenTaxes = { unpaid: 0n, credit: 0n };
export const openTaxes = ({ unpaid, credit }: OpenTaxes): bigint => unpaid - credit;
/** Conta da conferência, feita à parte da que a DRE usa (`withSaleTaxes`): se uma das duas mudar sozinha, a conferência diária acusa. */
export function nextOpenTaxes(open: OpenTaxes, month: { notes: bigint; credits: bigint; posted: bigint }): OpenTaxes {
  const covered = open.credit + month.credits;
  const unpaid = open.unpaid + (month.notes > covered ? month.notes - covered : 0n);
  return { unpaid: unpaid > month.posted ? unpaid - month.posted : 0n, credit: month.notes > covered ? 0n : covered - month.notes };
}

/**
 * O imposto das notas de venda, menos o crédito das compras, que falta nas deduções. O lançado à mão (fora as devoluções) já conta, no mês dele ou num
 * seguinte: por isso a conta anda desde um ano antes do período, e só os meses do período somam.
 * A CBS e o IBS a recuperar das compras do período voltam para o resultado inteiros: não passam pela guia desses impostos.
 */
async function missingSaleTaxes(tx: DatabaseTransaction, query: RawTotalsQuery): Promise<bigint> {
  const ruled = ruledPeriod(query);
  if (!ruled) return 0n;
  const months = (await tx.execute(sql`SELECT day::date::text AS first, LEAST((day + interval '1 month')::date - 1, ${ruled.to}::date)::text AS last
    FROM pg_catalog.generate_series(pg_catalog.date_trunc('month', GREATEST(${ruled.from}::timestamp - interval '1 year', ${RULE_SINCE}::timestamp)), ${ruled.to}::timestamp, interval '1 month') AS day`)).rows as Row[];
  let missing = 0n;
  let open = NO_OPEN_TAXES;
  for (const month of months) {
    const part = { ...ruled, from: String(month.first), to: String(month.last) };
    const { all } = await companyTaxes(tx, part, false);
    const row = await one(tx, sql`SELECT (${ledgerResult(part, 'competencia', sql`-e.amount_cents`, sql`${GROUP} = 'deducoes' AND c.id <> ${defaultCategoryId(query, 'devolucoes')}::uuid AND c.system_key IS DISTINCT FROM 'devolucoes_notas'`)}) AS posted`);
    const posted = big(row.posted) > 0n ? big(row.posted) : 0n;
    const { credits, reform } = await boughtCredits(tx, part);
    const next = nextOpenTaxes(open, { notes: all, credits, posted });
    if (part.to >= ruled.from) missing += openTaxes(next) - openTaxes(open) - reform;
    open = next;
  }
  return missing;
}

async function incomeByCash(tx: DatabaseTransaction, query: RawTotalsQuery): Promise<RawTotals> {
  const row = await one(tx, sql`
    SELECT (${ledgerResult(query, 'caixa', sql`e.amount_cents`, IN_RESULT)}) AS result,
           (${ledgerResult(query, 'caixa', sql`e.amount_cents`, sql`${IN_RESULT} AND c.kind = 'receita'`)}) AS cash_in,
           (${ledgerResult(query, 'caixa', sql`-e.amount_cents`, sql`${IN_RESULT} AND c.kind = 'despesa'`)}) AS cash_out`);
  return { dre_resultado: int(row.result), dre_caixa_entradas: int(row.cash_in), dre_caixa_saidas: int(row.cash_out) };
}

/** Fluxo: a direção é a do título; a transferência vale pelo líquido do dia; o resto, pelo sinal. Saldo = abertura + caixa. */
async function cashFlow(tx: DatabaseTransaction, query: RawTotalsQuery): Promise<RawTotals> {
  const flow = await one(tx, sql`
    WITH facts AS (
      SELECT CASE WHEN e.transfer_id IS NULL THEN d.direction END AS direction, SUM(e.amount_cents) AS cents
        FROM public.fin_ledger_entries AS e
        LEFT JOIN public.fin_documents AS d ON d.tenant_id = e.tenant_id AND d.company_id = e.company_id AND d.id = e.document_id
       WHERE ${mine('e', query)} AND e.basis = 'caixa' AND ${onDays('e.entry_date', query)}
       GROUP BY 1, e.entry_date, COALESCE(e.transfer_id, e.id)
    )
    SELECT COALESCE(SUM(CASE WHEN direction = 'receber' THEN cents WHEN direction IS NULL THEN GREATEST(cents, 0) ELSE 0 END), 0)::text AS cash_in,
           COALESCE(SUM(CASE WHEN direction = 'pagar' THEN -cents WHEN direction IS NULL THEN GREATEST(-cents, 0) ELSE 0 END), 0)::text AS cash_out
      FROM facts`);
  const balance = await one(tx, sql`
    SELECT (COALESCE((SELECT SUM(b.opening_balance_cents) FROM public.fin_bank_accounts AS b WHERE ${mine('b', query)} AND b.opening_date <= ${query.to}::date), 0)
          + COALESCE((SELECT SUM(e.amount_cents) FROM public.fin_ledger_entries AS e
                       WHERE ${mine('e', query)} AND e.basis = 'caixa' AND e.entry_date <= ${query.to}::date), 0))::text AS cents`);
  return { fluxo_entradas_realizadas: int(flow.cash_in), fluxo_saidas_realizadas: int(flow.cash_out), saldo_contas: int(balance.cents) };
}

/** Estoque: o saldo guardado hoje (por depósito e por produto) menos o que se moveu depois da data. */
async function inventory(tx: DatabaseTransaction, query: RawTotalsQuery): Promise<RawTotals> {
  const row = await one(tx, sql`
    WITH later AS (
      SELECT COALESCE(SUM(m.quantity), 0) AS qty, COALESCE(SUM(m.value_cents), 0) AS cents FROM public.inventory_stock_movements AS m
       WHERE ${mine('m', query)} AND m.location_id IS NOT NULL AND m.created_at >= ${ends(query)}
    )
    SELECT ((COALESCE((SELECT SUM(b.on_hand) FROM public.inventory_location_balances AS b WHERE ${mine('b', query)}), 0) - later.qty) * 1000)::bigint::text AS qty,
           (COALESCE((SELECT SUM(i.stock_value_cents) FROM public.inventory_item_stock AS i WHERE ${mine('i', query)}), 0) - later.cents)::text AS cents
      FROM later`);
  return { estoqueQuantidadeMilli: int(row.qty), estoqueValorCents: int(row.cents) };
}

const IN_KINDS = ['purchase_receipt', 'production_output', 'opening_balance', 'entry', 'transfer_in', 'sale_reversal', 'pos_reversal', 'service_order_reversal'];
const OUT_KINDS = ['sale_output', 'pos_sale', 'service_order_consume', 'production_consume', 'transfer_out', 'output', 'purchase_return'];
const ADJUST_KINDS = ['adjustment', 'count_adjustment'];

/** Movimentações: contagem por tipo; quantidade e valor pela corrente de saldo (depois − antes), não pela coluna do movimento. */
async function stockMovements(tx: DatabaseTransaction, query: RawTotalsQuery): Promise<RawTotals> {
  const row = await one(tx, sql`
    SELECT COUNT(*)::text AS total,
           COUNT(*) FILTER (WHERE m.movement_type IN ${list(IN_KINDS)})::text AS inbound,
           COUNT(*) FILTER (WHERE m.movement_type IN ${list(OUT_KINDS)})::text AS outbound,
           COUNT(*) FILTER (WHERE m.movement_type IN ${list(ADJUST_KINDS)})::text AS adjusted,
           (COALESCE(SUM(GREATEST(m.resulting_stock - m.previous_stock, 0)) FILTER (WHERE m.location_id IS NOT NULL), 0) * 1000)::bigint::text AS qty_in,
           (COALESCE(SUM(GREATEST(m.previous_stock - m.resulting_stock, 0)) FILTER (WHERE m.location_id IS NOT NULL), 0) * 1000)::bigint::text AS qty_out,
           COALESCE(SUM(m.resulting_value_cents - m.previous_value_cents) FILTER (WHERE m.location_id IS NOT NULL), 0)::text AS cents
      FROM public.inventory_stock_movements AS m
     WHERE ${mine('m', query)} AND ${during('m.created_at', query)}`);
  return {
    movimentacoes_estoque_total: int(row.total), movimentacoes_estoque_entradas: int(row.inbound), movimentacoes_estoque_saidas: int(row.outbound),
    movimentacoes_estoque_ajustes: int(row.adjusted), movimentacoes_estoque_quantidade_entrou: int(row.qty_in),
    movimentacoes_estoque_quantidade_saiu: int(row.qty_out), movimentacoes_estoque_quantidade_variacao: safe(big(row.qty_in) - big(row.qty_out)),
    estoque_valor_movimentado: int(row.cents),
  };
}

/**
 * Dias médios ponderados das baixas do período que não foram estornadas até o fim dele, menos as de antes do período estornadas nele (o mês
 * fechado não muda; a diferença entra no mês do estorno). Adiantamento (pago antes da emissão) fica fora. O que sobra é negativo: sem base.
 * R-F6-84 (b): sem as baixas sem dinheiro, aqui pela ORIGEM da baixa (o relatório olha a conta): devolução e retenção.
 */
async function averageDays(tx: DatabaseTransaction, query: RawTotalsQuery, direction: 'receber' | 'pagar'): Promise<number | null> {
  const row = await one(tx, sql`
    SELECT COALESCE(SUM(m.sign * s.principal_cents * (s.paid_on - d.competence_date)), 0)::text AS weighted, COALESCE(SUM(m.sign * s.principal_cents), 0)::text AS total
      FROM public.fin_documents AS d
      JOIN public.fin_installments AS i ON i.tenant_id = d.tenant_id AND i.company_id = d.company_id AND i.document_id = d.id
      JOIN public.fin_settlements AS s ON s.tenant_id = i.tenant_id AND s.company_id = i.company_id AND s.installment_id = i.id AND s.kind = 'baixa'
      LEFT JOIN public.fin_settlements AS undone ON undone.tenant_id = s.tenant_id AND undone.company_id = s.company_id AND undone.reversal_of = s.id
      CROSS JOIN LATERAL (SELECT CASE WHEN s.paid_on >= ${query.from}::date THEN 1 ELSE -1 END AS sign) AS m
     WHERE ${mine('d', query)} AND d.direction = ${direction} AND s.source NOT IN ('retencao', 'devolucao') AND s.paid_on >= d.competence_date
       AND CASE WHEN s.paid_on >= ${query.from}::date THEN s.paid_on <= ${query.to}::date AND (undone.id IS NULL OR undone.paid_on > ${query.to}::date)
                ELSE ${onDays('undone.paid_on', query)} END`);
  const [weighted, total] = [big(row.weighted), big(row.total)];
  return total > 0n && weighted >= 0n ? ratio(weighted, total) : null;
}

/** ICMS, PIS e Cofins da venda que saem da receita, menos os das devoluções: o total e, se `withGoods`, a parte da mercadoria com custo e a da sem custo. */
async function companyTaxes(tx: DatabaseTransaction, query: RawTotalsQuery, withGoods: boolean): Promise<{ all: bigint; goods: bigint; uncosted: bigint }> {
  const sold = await soldTaxes(tx, query, { sales: confirmedIn, till: tillIn, lacking: withGoods ? lackingInPeriod(query) : NOTHING_LACKING });
  const ruled = ruledPeriod(query);
  if (!ruled) return sold;
  const notes = (await returnedByNotes(tx, ruled)).goods;
  const undone = await undoneTaxes(tx, query, notes);
  const back = withGoods ? await returnedGoods(tx, query, notes.map(({ note }) => ({ note, cents: undone.get(note)!.goods }))) : { goods: 0n, uncosted: 0n };
  return { all: sold.all - notes.reduce((sum, { note }) => sum + undone.get(note)!.all, 0n), goods: sold.goods - back.goods, uncosted: sold.uncosted - back.uncosted };
}

/** Indicadores: a fórmula fechada refeita com os números brutos daqui (nunca com os relatórios que o indicador usa). */
async function kpis(tx: DatabaseTransaction, query: RawTotalsQuery): Promise<RawTotals> {
  const facts = await salesFacts(tx, query);
  const returned = await returnedByNotes(tx, query);
  const revenue = facts.salesCents + facts.posCents - returned.cents;
  const sold = await goodsSold(tx, query, facts.posCents);
  const back = await returnedGoods(tx, query, returned.goods);
  const taxes = await companyTaxes(tx, query, true);
  const goods = sold.cents - back.goods - taxes.goods;
  // PEND-330: a margem gerencial também deixa de fora o que foi vendido (menos devolvido) de item sem custo, com o imposto dele.
  const costed = revenue - taxes.all - (sold.uncosted - back.uncosted - taxes.uncosted);
  const cost = await costOfSales(tx, query) - await costLeftOut(tx, query);
  // Venda sem a baixa do estoque e nenhum custo no período: a margem de 100 % não vale.
  const costless = cost <= 0n && sold.withoutCost;
  const position = query.to < query.today ? query.to : query.today;
  // Pago até o dia = baixas − estornos até o dia, por parcela; somado por vencimento.
  const due = (await tx.execute(sql`
    WITH open_items AS (
      SELECT i.amount_cents, i.due_date,
             (SELECT COALESCE(SUM(CASE s.kind WHEN 'baixa' THEN s.principal_cents ELSE -s.principal_cents END), 0) FROM public.fin_settlements AS s
               WHERE s.tenant_id = i.tenant_id AND s.company_id = i.company_id AND s.installment_id = i.id AND s.paid_on <= ${position}::date) AS paid
        FROM public.fin_installments AS i
        JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
       WHERE ${mine('i', query)} AND d.direction = 'receber' AND d.status <> 'cancelado' AND i.status NOT IN ('cancelada', 'renegociada')
         AND ${onDays('i.due_date', query)}
    )
    SELECT due_date::text AS due_date, SUM(amount_cents)::text AS total, SUM(GREATEST(amount_cents - paid, 0))::text AS open FROM open_items GROUP BY due_date`)).rows as Row[];
  // PEND-217: o dia até quando se paga sem atraso, vencimento por vencimento (o relatório usa um corte só).
  const payableUntil = (dueDate: string): string => position >= OVERDUE_BANKING_DAY_SINCE ? nextBankingDay(dueDate) : dueDate;
  const total = due.reduce((sum, row) => sum + big(row.total), 0n);
  const overdue = due.reduce((sum, row) => payableUntil(String(row.due_date)) < position ? sum + big(row.open) : sum, 0n);
  return {
    ticket_medio: ratio(revenue, facts.salesCount + facts.posCount),
    margem_bruta_gerencial_bp: costed > 0n && !costless ? ratioBp(safe(costed - cost), safe(costed)) : null,
    margem_mercadoria_bp: goods > 0n ? ratioBp(safe(goods - cost), safe(goods)) : null,
    inadimplencia_bp: ratioBp(safe(overdue), safe(total)),
    pmr_dias: await averageDays(tx, query, 'receber'),
    pmp_dias: await averageDays(tx, query, 'pagar'),
  };
}

/* ------------------------------------------------------------------------------------------------
 * O que é conferido
 * ---------------------------------------------------------------------------------------------- */

const LEDGER = 'razão de estoque, pela corrente de saldo';
const FINANCE = 'razão financeiro';
const SALES = 'vendas confirmadas de Vendas, sem as espelhadas do caixa';
const POS = 'vendas do caixa não canceladas, pelo dia da empresa';
const RETURNS = 'notas de devolução de venda';
const SETTLED = 'baixas com dinheiro, menos os estornos do período × emissão do título';
const TASKS = 'registros de tarefas, com a regra refeita no banco';
const ITEMS = 'cadastro de produtos e serviços, por tipo e situação';
const TALKS = 'conversas do atendimento, por situação e prazo';

export const REPORT_CHECKS: readonly ReportCheck[] = Object.freeze<ReportCheck[]>([
  {
    reportKey: 'compras',
    variants: [{
      name: 'padrao', query: {}, read: purchases,
      totals: [
        cents('entradasLiquidasCents', 'Entradas de mercadoria líquidas de devoluções', LEDGER),
        cents('entradasCents', 'Entradas de mercadoria', LEDGER),
        cents('devolvidoCents', 'Devoluções de compra', LEDGER),
        cents('valorPedidoCents', 'Valor dos pedidos de compra', 'cabeçalho dos pedidos de compra'),
        count('pedidosEmitidos', 'Pedidos de compra emitidos', 'pedidos de compra'),
      ],
    }],
    notReconciled: { emAbertoCents: 'Posição estimada linha a linha (valor × quantidade ainda não entregue, arredondada por linha): nenhum outro registro guarda esse número.' },
  },
  {
    reportKey: 'cmv',
    variants: [{
      name: 'padrao', query: {}, read: cogs,
      totals: [
        cents('cmvCents', 'CMV', 'eventos contábeis do estoque'),
        cents('saidasCents', 'Saídas a custo', LEDGER),
        cents('estornosCents', 'Estornos e devoluções', LEDGER),
      ],
    }],
    notReconciled: {},
  },
  {
    reportKey: 'contratos',
    variants: [{
      name: 'padrao', query: {}, read: contracts,
      totals: [
        cents('faturadoCents', 'Faturado dos contratos', 'rateio dos títulos a receber de origem contrato'),
        count('contratosAtivos', 'Contratos ativos', 'cadastro dos contratos'),
        count('contratosCancelados', 'Contratos encerrados no período', 'cadastro dos contratos'),
      ],
    }],
    notReconciled: {
      receitaRecorrenteMensalCents: 'Valor calculado do contrato vigente (itens, descontos e reajustes, mensalizado): não vira lançamento em nenhuma tabela, então não há fonte para comparar.',
      receitaRecorrentePerdidaCents: 'Mesmo cálculo da receita recorrente mensal, para os contratos encerrados: não há registro independente desse valor.',
    },
  },
  {
    reportKey: 'dre_gerencial',
    variants: [
      { name: 'competencia', query: { basis: 'competencia' }, wholeMonth: true, read: incomeByCompetence,
        totals: [cents('dre_resultado', 'Resultado (competência)', FINANCE), cents('dre_receita_bruta', 'Receita bruta', FINANCE)] },
      { name: 'caixa', query: { basis: 'caixa' }, wholeMonth: true, read: incomeByCash,
        totals: [cents('dre_resultado', 'Resultado (caixa)', FINANCE), cents('dre_caixa_entradas', 'Entradas de caixa', FINANCE), cents('dre_caixa_saidas', 'Saídas de caixa', FINANCE)] },
    ],
    notReconciled: {},
  },
  {
    reportKey: 'fluxo_caixa',
    variants: [{
      name: 'padrao', query: {}, read: cashFlow,
      totals: [
        cents('fluxo_entradas_realizadas', 'Entradas realizadas', FINANCE),
        cents('fluxo_saidas_realizadas', 'Saídas realizadas', FINANCE),
        cents('saldo_contas', 'Saldo das contas', `saldo inicial das contas + ${FINANCE}`),
      ],
    }],
    notReconciled: {
      fluxo_previsto_entradas: 'A conferência vai só até ontem, e parcela que venceu até ontem é vencida, não prevista: aqui o previsto é sempre zero.',
      fluxo_previsto_saidas: 'A conferência vai só até ontem, e parcela que venceu até ontem é vencida, não prevista: aqui o previsto é sempre zero.',
    },
  },
  {
    reportKey: 'vendas',
    variants: [{
      name: 'padrao', query: {}, read: sales,
      totals: [
        cents('faturamentoCents', 'Faturamento', `${SALES} + ${POS}`),
        cents('totalCobradoCents', 'Total cobrado nas vendas', `${SALES} + ${POS}`),
        cents('devolucoesCents', 'Devoluções de vendas', RETURNS),
        cents('faturamentoLiquidoCents', 'Faturamento líquido de devoluções', `${SALES} + ${POS} − ${RETURNS}`),
        cents('faturamentoVendasCents', 'Faturamento do canal Vendas', SALES),
        cents('faturamentoPdvCents', 'Faturamento do canal PDV', POS),
        count('vendas', 'Quantidade de vendas', `${SALES} + ${POS}`),
        count('vendasVendas', 'Quantidade do canal Vendas', SALES),
        count('vendasPdv', 'Quantidade do canal PDV', POS),
      ],
    }],
    notReconciled: { ticketMedioCents: 'É o faturamento líquido dividido pela quantidade, e os dois são conferidos aqui; o ticket médio é refeito no relatório de indicadores.' },
    ignoredLines: [{
      label: /relatório de vendas \(com as vendas do PDV espelhadas/u,
      reason: 'Compara o caixa com o espelho em Vendas, que é gravado depois e pode faltar: venda do caixa sem espelho não é erro do relatório. O faturamento é conferido direto nas vendas do caixa.',
    }],
  },
  {
    reportKey: 'estoque',
    variants: [{
      name: 'padrao', query: {}, read: inventory,
      totals: [
        cents('estoqueValorCents', 'Valor do estoque', 'valor guardado por produto voltado à data'),
        { total: 'estoqueQuantidadeMilli', unit: 'milesimos', label: 'Quantidade em estoque', source: 'saldo por depósito voltado à data' },
      ],
    }],
    notReconciled: {},
  },
  {
    reportKey: 'movimentacoes_estoque',
    variants: [{
      name: 'padrao', query: {}, read: stockMovements,
      totals: [
        cents('estoque_valor_movimentado', 'Valor movimentado', LEDGER),
        count('movimentacoes_estoque_total', 'Movimentos', LEDGER),
        count('movimentacoes_estoque_entradas', 'Movimentos de entrada', LEDGER),
        count('movimentacoes_estoque_saidas', 'Movimentos de saída', LEDGER),
        count('movimentacoes_estoque_ajustes', 'Movimentos de ajuste', LEDGER),
        { total: 'movimentacoes_estoque_quantidade_entrou', unit: 'milesimos', label: 'Quantidade que entrou', source: LEDGER },
        { total: 'movimentacoes_estoque_quantidade_saiu', unit: 'milesimos', label: 'Quantidade que saiu', source: LEDGER },
        { total: 'movimentacoes_estoque_quantidade_variacao', unit: 'milesimos', label: 'Variação da quantidade', source: LEDGER },
      ],
    }],
    notReconciled: {},
  },
  {
    reportKey: 'indicadores',
    variants: [{
      name: 'padrao', query: {}, read: kpis,
      totals: [
        cents('ticket_medio', 'Ticket médio', `${SALES} + ${POS} − ${RETURNS}`),
        { total: 'margem_bruta_gerencial_bp', unit: 'pontos_base', label: 'Margem bruta gerencial', source: 'vendas, notas de devolução e razão de estoque, venda por venda' },
        { total: 'margem_mercadoria_bp', unit: 'pontos_base', label: 'Margem da mercadoria', source: 'itens vendidos que não são serviço, notas de devolução e razão de estoque, venda por venda' },
        { total: 'inadimplencia_bp', unit: 'pontos_base', label: 'Inadimplência', source: 'parcelas a receber, baixas e estornos' },
        { total: 'pmr_dias', unit: 'dias', label: 'Prazo médio de recebimento', source: SETTLED },
        { total: 'pmp_dias', unit: 'dias', label: 'Prazo médio de pagamento', source: SETTLED },
      ],
    }],
    notReconciled: {
      giro_estoque: 'Sai do serviço de indicadores do estoque, que já se recusa a responder quando o razão não fecha; saldo e valor são conferidos no relatório de estoque.',
      cobertura_dias: 'Mesma origem do giro (serviço de indicadores do estoque), que se recusa a responder quando o razão não fecha.',
      contratos_receita_recorrente_mensal: 'Valor calculado do contrato vigente, sem lançamento em nenhuma tabela: não há fonte para comparar (igual ao relatório de contratos).',
    },
  },
  {
    reportKey: 'tarefas',
    variants: [{
      name: 'padrao', query: {}, read: operational('tarefas'),
      totals: [
        count('operacional_tarefas_total', 'Total de tarefas', TASKS), count('operacional_tarefas_abertas', 'Tarefas abertas', TASKS),
        count('operacional_tarefas_concluidas', 'Tarefas concluídas', TASKS), count('operacional_tarefas_atrasadas', 'Tarefas atrasadas', TASKS),
        count('operacional_tarefas_alta_prioridade', 'Tarefas de alta prioridade', TASKS),
      ],
    }],
    notReconciled: {},
  },
  {
    reportKey: 'catalogo_itens',
    variants: [{
      name: 'padrao', query: {}, read: operational('produtos'),
      totals: [
        count('operacional_catalogo_itens', 'Itens no catálogo', ITEMS), count('operacional_produtos_ativos', 'Itens ativos (produtos, serviços e kits)', ITEMS),
        count('operacional_catalogo_produtos', 'Produtos no catálogo', ITEMS), count('operacional_catalogo_servicos', 'Serviços no catálogo', ITEMS),
      ],
    }],
    notReconciled: {},
  },
  {
    reportKey: 'atendimentos',
    variants: [{
      name: 'padrao', query: {}, read: operational('conversas'),
      totals: [
        count('operacional_conversas_total', 'Total de atendimentos', TALKS), count('operacional_conversas_pendentes', 'Atendimentos pendentes', TALKS),
        count('operacional_conversas_atrasadas', 'Atendimentos com SLA estourado', TALKS), count('operacional_conversas_resolvidas', 'Atendimentos resolvidos', TALKS),
      ],
    }],
    notReconciled: {},
  },
  {
    // Cada linha do resumo já é um total: a comparação vem no bloco do relatório, refeito da fonte bruta na mesma execução.
    reportKey: 'resumo_operacional',
    variants: [{ name: 'padrao', query: {}, totals: [], read: async () => ({}) }],
    notReconciled: {},
    requiresBlock: true,
  },
]);

/** Relatórios da biblioteca SEM conferência bruta, com o motivo escrito. */
export const REPORTS_NOT_RECONCILED: Readonly<Record<string, string>> = Object.freeze({
  contas_do_periodo: 'Traz a própria conferência a cada execução (baixas do período + contas criadas no período), por outro caminho de SQL.',
  oportunidades: 'Traz a própria conferência a cada execução (valor aberto da lista × resumo). Oportunidade não tem lançamento em outra tabela.',
  vendas_do_caixa: 'Traz a própria conferência a cada execução; as vendas do caixa já são conferidas na fonte bruta no relatório de vendas.',
});

/** Relatórios da biblioteca que não têm conferência nem motivo escrito (o esperado é nenhum). */
export function uncoveredReports(library: ReadonlyArray<Pick<AnyLibraryReport, 'key'>>, checks: readonly ReportCheck[] = REPORT_CHECKS,
  exempt: Readonly<Record<string, string>> = REPORTS_NOT_RECONCILED): string[] {
  const checked = new Set(checks.map((check) => check.reportKey));
  return library.map((report) => report.key).filter((key) => !checked.has(key) && !(Object.hasOwn(exempt, key) && exempt[key]!.trim() !== ''));
}
