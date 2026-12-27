import { sql } from 'drizzle-orm';

import { assertSafeCents } from '../../../../shared/src/money.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { CMV_ORIGINS, cmvBySaleDay } from './cmv.reader.js';
import { postgresSalesAggregates } from './sales-channel.aggregates.js';
import { UUID, rowsOf, safeInt } from './sales-channel.sql.js';
import { ledgerLines, resolved } from './sales-returns.reader.js';

import type { BusinessDate } from '../../../../shared/src/report-period.js';
import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { SalesScope } from '../../sales/sales.types.js';
import type { SalesReturnsQuery } from './sales-returns.reader.js';

/*
 * PEND-218: a margem só da MERCADORIA, com a venda e o custo da mesma coisa. Só lê, no `tx` do relatório, a empresa inteira.
 *
 * Venda: os itens de produto e kit dos dois canais, pela mesma soma por item do relatório de vendas (sem desconto, imposto cobrado do cliente,
 * frete nem outros custos), menos a parte de mercadoria das notas de devolução. O tipo do item é o do cadastro; o que o caixa vendeu sem
 * cadastro conta como mercadoria, como no próprio caixa.
 * Custo: o da margem gerencial (`cmvBySaleDay`) sem o material gasto em ordem de serviço, que é custo do serviço.
 */
export interface GoodsMarginQuery { scope: SalesScope; period: { from: BusinessDate; to: BusinessDate }; start: Date; end: Date; businessUnitIds: readonly string[] }
export interface GoodsMarginFacts { revenueCents: number; costCents: number }

const GOODS_ORIGINS = CMV_ORIGINS.filter((origin) => origin !== 'ordem_servico');

/** Dos itens e variações pedidos, os que o cadastro diz que são serviço (id em minúsculas). */
async function services(tx: DatabaseTransaction, scope: SalesScope, keys: readonly string[]): Promise<ReadonlySet<string>> {
  const ids = sql`${sql.param([...new Set(keys.filter((key) => UUID.test(key)).map((key) => key.toLowerCase()))])}::uuid[]`;
  const item = sql`t.tenant_id = ${scope.tenantId} AND t.company_id = ${scope.companyId} AND t.type = 'servico'`;
  const rows = rowsOf(await tx.execute(sql`
    SELECT t.id::text AS id FROM public.catalog_items AS t WHERE ${item} AND t.id = ANY (${ids})
    UNION SELECT v.id::text FROM public.catalog_item_variants AS v JOIN public.catalog_items AS t ON t.id = v.item_id AND t.tenant_id = v.tenant_id AND t.company_id = v.company_id
     WHERE ${item} AND v.id = ANY (${ids})`));
  return new Set(rows.map((row) => String(row.id)));
}

/** Frete, seguro e outras despesas dentro da nota `n`, pelo cálculo gravado dela. */
const NOTE_EXTRAS = sql`(SELECT COALESCE(pg_catalog.sum(COALESCE((i.item #>> '{allocated,freightCents}')::bigint, 0) + COALESCE((i.item #>> '{allocated,insuranceCents}')::bigint, 0)
      + COALESCE((i.item #>> '{allocated,otherCents}')::bigint, 0)), 0)
    FROM public.fiscal_tax_calculations AS k CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(k.result -> 'items') AS i(item)
   WHERE k.id = n.calculation_id AND k.tenant_id = n.tenant_key AND k.company_id = n.company_key)`;
const NOTE_IPI_ST = sql`(SELECT COALESCE(pg_catalog.sum((t.line ->> 'amountCents')::bigint), 0)
    FROM public.fiscal_tax_calculations AS k CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(k.result -> 'items') AS i(item)
   CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(COALESCE(i.item -> 'taxes', '[]'::jsonb)) AS t(line)
   WHERE k.id = n.calculation_id AND k.tenant_id = n.tenant_key AND k.company_id = n.company_key AND t.line ->> 'taxKind' IN ('ipi', 'icms_st') AND (t.line ->> 'informative') IS DISTINCT FROM 'true')`;

/** A mercadoria que voltou: o que a devolução tirou do faturamento, sem tributo e sem a parte de frete e despesas da nota. */
async function returnedGoods(tx: DatabaseTransaction, query: SalesReturnsQuery): Promise<number> {
  const rows = rowsOf(await tx.execute(sql`
    SELECT COALESCE(pg_catalog.sum(line.cents) FILTER (WHERE line.tax IS NULL), 0)::text AS cents, (n.document_cents - ${NOTE_IPI_ST})::text AS note_cents, ${NOTE_EXTRAS}::text AS extras
      FROM ${resolved(ledgerLines(query.scope, query.period), query)} GROUP BY n.id`));
  return rows.reduce((sum, row) => {
    const cents = safeInt(row.cents, 'returned');
    const note = safeInt(row.note_cents, 'return_note');
    // Nota desfeita em parte (crédito já usado): o frete sai na mesma proporção.
    const extras = note === 0 ? 0 : Number(divideRoundHalfEven(BigInt(cents) * BigInt(safeInt(row.extras, 'return_extras')), BigInt(note)));
    return assertSafeCents(sum + cents - extras);
  }, 0);
}

export async function postgresGoodsMargin(tx: DatabaseTransaction, { scope, period, start, end, businessUnitIds }: GoodsMarginQuery): Promise<GoodsMarginFacts> {
  const read = postgresSalesAggregates(tx);
  const query = { scope, period, grouping: 'item' as const, ownerId: null };
  const items = [...(await read.sales(query)).groups, ...(await read.pos({ ...query, businessUnitIds })).groups];
  const service = await services(tx, scope, items.map((item) => item.key));
  const sold = items.filter((item) => !service.has(item.key.toLowerCase())).reduce((sum, item) => assertSafeCents(sum + item.cents), 0);
  const returned = await returnedGoods(tx, { scope, period, grouping: 'canal', sales: { ownerId: null }, pos: { ownerId: null, businessUnitIds, complete: true } });
  return { revenueCents: assertSafeCents(sold - returned), costCents: await cmvBySaleDay(tx, { ...scope, ...period, start, end, origins: GOODS_ORIGINS }) };
}