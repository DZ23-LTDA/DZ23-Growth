import { sql, type SQL } from 'drizzle-orm';

import { assertSafeCents } from '../../../../shared/src/money.js';

import type { BusinessDate } from '../../../../shared/src/report-period.js';
import type { DatabaseTransaction } from '../../database/connection/client.js';

/*
 * F6-C2 (REQ-F6-006, REQ-F6-034): leitor do relatório de CMV. SÓ LÊ, no `tx` recebido (a transação READ ONLY REPEATABLE
 * READ do motor, com o escopo da empresa já ligado): nenhuma escrita, nenhuma segunda conexão
 * (`f6-relatorios-so-leem.test.ts`, `f5-sem-segunda-conexao.test.ts`). Não chama nenhum serviço do estoque.
 *
 * Fontes:
 * - `inventory_stock_movements` (o razão, ADR-0007): saídas por venda, PDV e OS e os estornos/devoluções delas, pelo
 *   `value_cents` GRAVADO (custo médio da empresa na saída; valor exato da saída no estorno). Nada é recalculado.
 *   Tipos do CHECK da `20261213000200`: sale_output/sale_reversal (Vendas), pos_sale/pos_reversal (PDV) e
 *   service_order_consume/service_order_reversal (OS). Ajuste, contagem, transferência, produção, compra e abertura ficam
 *   de fora. Só o caminho novo (com depósito): o legado sem depósito não tem valor.
 * - `accounting_events` (conferência): o `AccountingEvent` do domínio `inventory` gravado pela F5-H1 na mesma transação de
 *   cada movimento (ADR-0007 §2.13): `inventory.cogs.posted` (venda e PDV, e as devoluções parciais delas),
 *   `inventory.service_order.consumed` (OS, e as devoluções da peça) e `inventory.movement.reversed` (estornos totais).
 *   O valor vem das LINHAS do evento (`amountCents`, com sinal); o movimento citado pela linha só classifica a origem
 *   (venda, PDV ou OS). A data é a `occurred_on` do evento (data de negócio no fuso da empresa).
 *
 * Regras de escopo, sempre em AND (nunca ampliam): inquilino e empresa da sessão em toda tabela (além do RLS); unidade pelo
 * DEPÓSITO (`inventory_locations.business_unit_id`): `null` = dono (todos); lista (mesmo vazia) = `IS NULL OR = ANY(lista)`
 * — lista vazia = só depósitos sem unidade, NUNCA "sem filtro"; todo valor (datas, ids, fuso e os próprios tipos de
 * movimento e de evento) vai como parâmetro do drizzle (`$n`); só identificadores fixos entram no texto.
 */

export const CMV_ORIGINS = ['venda', 'pdv', 'ordem_servico'] as const;
export type CmvOrigin = (typeof CMV_ORIGINS)[number];

/** Tipo de movimento da saída e da volta (estorno total ou devolução parcial) de cada origem. */
export const CMV_ORIGIN_MOVEMENT_TYPES: Readonly<Record<CmvOrigin, { outflow: string; reversal: string }>> = Object.freeze({
  venda: Object.freeze({ outflow: 'sale_output', reversal: 'sale_reversal' }),
  pdv: Object.freeze({ outflow: 'pos_sale', reversal: 'pos_reversal' }),
  ordem_servico: Object.freeze({ outflow: 'service_order_consume', reversal: 'service_order_reversal' }),
});

/** Eventos do estoque que carregam CMV (saída, devolução parcial) e o estorno total delas (ADR-0007 §2.13). */
const CMV_EVENT_TYPES = ['inventory.cogs.posted', 'inventory.service_order.consumed', 'inventory.movement.reversed'] as const;

export type CmvGroupBy = 'produto' | 'origem' | 'mes' | 'total';

export interface CmvReaderQuery {
  tenantId: string;
  companyId: string;
  /** Fuso da empresa (nome IANA): a chave do mês e o dia do evento contábil. */
  timeZone: string;
  /** Início do período (inclusivo), do dia de negócio no fuso da empresa. */
  start: Date;
  /** Fim do período (exclusivo): meia-noite do dia seguinte ao último dia, no fuso da empresa. */
  end: Date;
  /** O mesmo período em datas de negócio (o evento contábil é por data). */
  from: BusinessDate;
  to: BusinessDate;
  groupBy: CmvGroupBy;
  /** Origens escolhidas (nunca vazia: sem filtro = as três). */
  origins: CmvOrigin[];
  productIds: string[];
  locationIds: string[];
  /** `null` só para o dono (todos os depósitos); senão SEMPRE lista (vazia = só depósitos sem unidade). */
  businessUnitIds: string[] | null;
}

/** Fato do razão por grupo: Σ saídas (sem sinal) e Σ estornos/devoluções (sem sinal). CMV = saídas − estornos. */
export interface CmvFact { key: string; outflowCents: number; reversalCents: number }

export interface CmvReader {
  /** Σ valor das saídas e dos estornos/devoluções por grupo, no período e nas origens escolhidas. */
  movements(tx: DatabaseTransaction, query: CmvReaderQuery): Promise<CmvFact[]>;
  /** Conferência: CMV pelo evento contábil do estoque = −Σ `amountCents` das linhas dos eventos de CMV no período. */
  accountingEventsCmv(tx: DatabaseTransaction, query: CmvReaderQuery): Promise<number>;
  /** Nome do produto de cada chave (só `produto`). */
  labels(tx: DatabaseTransaction, query: CmvReaderQuery, keys: readonly string[]): Promise<Map<string, string>>;
}

type Row = Record<string, unknown>;

async function rowsOf(tx: DatabaseTransaction, query: SQL): Promise<Row[]> {
  const result = await tx.execute(query);
  return result.rows as Row[];
}

function centsOf(value: unknown): number {
  const text = typeof value === 'number' ? String(value) : String(value ?? '');
  if (!/^-?\d+$/u.test(text)) throw new Error('REPORT_CMV_DB_CENTS_INVALID');
  return assertSafeCents(Number(text));
}

function textArray(values: readonly string[]): SQL {
  return sql`ARRAY[${sql.join(values.length > 0 ? values.map((value) => sql`${value}`) : [sql`NULL`], sql`, `)}]::text[]`;
}

/** Filtro opcional por lista de ids (vazia = sem filtro: é escolha de quem vê, não escopo de acesso). */
function inList(column: SQL, values: readonly string[]): SQL {
  return values.length === 0 ? sql`` : sql` AND ${column}::text = ANY(${textArray(values)})`;
}

/** Escopo de unidade pelo depósito: `null` só para o dono; lista (mesmo vazia) mantém o filtro. */
function unitScope(column: SQL, unitIds: string[] | null): SQL {
  return unitIds === null ? sql`` : sql` AND (${column} IS NULL OR ${column}::text = ANY(${textArray(unitIds)}))`;
}

const outflowTypes = (origins: readonly CmvOrigin[]): string[] => origins.map((origin) => CMV_ORIGIN_MOVEMENT_TYPES[origin].outflow);
const reversalTypes = (origins: readonly CmvOrigin[]): string[] => origins.map((origin) => CMV_ORIGIN_MOVEMENT_TYPES[origin].reversal);
const allTypes = (origins: readonly CmvOrigin[]): string[] => [...outflowTypes(origins), ...reversalTypes(origins)];

/** Origem do movimento (venda, pdv, ordem_servico), com os tipos e os nomes como parâmetros. */
function originOf(column: SQL): SQL {
  const branches = CMV_ORIGINS.map((origin) => {
    const types = CMV_ORIGIN_MOVEMENT_TYPES[origin];
    return sql`WHEN ${column} = ANY(${textArray([types.outflow, types.reversal])}) THEN ${origin}::text`;
  });
  return sql`(CASE ${sql.join(branches, sql` `)} END)`;
}

function groupKey(query: CmvReaderQuery): SQL {
  switch (query.groupBy) {
    case 'produto': return sql`m.product_id::text`;
    case 'origem': return originOf(sql`m.movement_type`);
    case 'mes': return sql`pg_catalog.to_char(m.created_at AT TIME ZONE ${query.timeZone}, 'YYYY-MM')`;
    case 'total': return sql`''::text`;
  }
}

export const postgresCmvReader: CmvReader = {
  async movements(tx, query) {
    const rows = await rowsOf(tx, sql`
      SELECT ${groupKey(query)} AS group_key,
             COALESCE(-pg_catalog.sum(m.value_cents) FILTER (WHERE m.movement_type = ANY(${textArray(outflowTypes(query.origins))})), 0)::text AS outflow_cents,
             COALESCE(pg_catalog.sum(m.value_cents) FILTER (WHERE m.movement_type = ANY(${textArray(reversalTypes(query.origins))})), 0)::text AS reversal_cents
        FROM public.inventory_stock_movements AS m
        JOIN public.inventory_locations AS loc
          ON loc.tenant_id = m.tenant_id AND loc.company_id = m.company_id AND loc.id = m.location_id
       WHERE m.tenant_id = ${query.tenantId} AND m.company_id = ${query.companyId}
         AND m.location_id IS NOT NULL
         AND m.movement_type = ANY(${textArray(allTypes(query.origins))})
         AND m.created_at >= ${query.start} AND m.created_at < ${query.end}
         ${inList(sql`m.product_id`, query.productIds)}${inList(sql`m.location_id`, query.locationIds)}
         ${unitScope(sql`loc.business_unit_id`, query.businessUnitIds)}
       GROUP BY 1
       ORDER BY 1`);
    return rows.map((row) => ({ key: String(row.group_key), outflowCents: centsOf(row.outflow_cents), reversalCents: centsOf(row.reversal_cents) }));
  },

  async accountingEventsCmv(tx, query) {
    // Valor: as linhas do evento (fonte independente do razão para o valor). O movimento citado só classifica a origem;
    // produto e depósito vêm da linha do evento; a unidade, do depósito da linha.
    const rows = await rowsOf(tx, sql`
      SELECT COALESCE(-pg_catalog.sum((line.value ->> 'amountCents')::bigint), 0)::text AS cents
        FROM public.accounting_events AS e
        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(e.payload -> 'lines') AS line(value)
        JOIN public.inventory_stock_movements AS m
          ON m.tenant_id = e.tenant_id AND m.company_id = e.company_id AND m.id::text = line.value ->> 'movementId'
        LEFT JOIN public.inventory_locations AS loc
          ON loc.tenant_id = e.tenant_id AND loc.company_id = e.company_id AND loc.id::text = line.value ->> 'locationId'
       WHERE e.tenant_id = ${query.tenantId} AND e.company_id = ${query.companyId}
         AND e.source_domain = ${'inventory'}
         AND e.event_type = ANY(${textArray(CMV_EVENT_TYPES)})
         -- FIX-F6-W6: evento gravado noutro fuso (a empresa trocou) tem o dia do fuso antigo; aí vale o instante, como no movimento.
         AND e.occurred_on BETWEEN ${query.from}::date - 1 AND ${query.to}::date + 1
         AND CASE WHEN e.timezone = ${query.timeZone} THEN e.occurred_on BETWEEN ${query.from}::date AND ${query.to}::date
                  ELSE e.recorded_at >= ${query.start} AND e.recorded_at < ${query.end} END
         AND m.movement_type = ANY(${textArray(allTypes(query.origins))})
         ${inList(sql`(line.value ->> 'productId')`, query.productIds)}${inList(sql`(line.value ->> 'locationId')`, query.locationIds)}
         ${unitScope(sql`loc.business_unit_id`, query.businessUnitIds)}`);
    return centsOf(rows[0]?.cents ?? '0');
  },

  async labels(tx, query, keys) {
    if (keys.length === 0 || query.groupBy !== 'produto') return new Map();
    const rows = await rowsOf(tx, sql`
      SELECT t.id::text AS id, t.name AS name
        FROM public.catalog_items AS t
       WHERE t.tenant_id = ${query.tenantId} AND t.company_id = ${query.companyId} AND t.id::text = ANY(${textArray(keys)})
       ORDER BY 1`);
    return new Map(rows.map((row) => [String(row.id), String(row.name)]));
  },
};

const UUID_TEXT = sql.raw("'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'");

/**
 * O custo da mercadoria vendida para as duas MARGENS, da empresa inteira, sempre no dia DA VENDA, qualquer que seja o dia em que o estoque saiu
 * ou voltou (PEND-218; no caixa, FIX-REV-A, achado B2): a venda sem internet, a lançada com data anterior e a que teve a baixa completada depois
 * levam o custo para o dia do faturamento delas. O relatório de CMV continua pela data do movimento.
 * - Vendas: a data da venda. Na cancelada, a saída e a volta caem no mesmo dia e se anulam.
 * - Caixa: o dia gravado na venda.
 * - Ordem de serviço: o dia da venda dela. Peça de ordem que ainda não virou venda espera a venda.
 * - Saída que não é de venda, venda do caixa nem ordem registrada: o dia em que saiu.
 * F6-H2: cada origem é uma soma à parte; dentro de um OR, o banco procurava a venda uma vez por saída. A chave em texto vira uuid antes da
 * junção (`OFFSET 0`): com RLS, o Postgres não leva função de texto para dentro do índice.
 */
export async function cmvBySaleDay(tx: DatabaseTransaction, query: { tenantId: string; companyId: string; start: Date; end: Date; from: BusinessDate; to: BusinessDate }): Promise<number> {
  const own = (alias: string): SQL => sql`${sql.raw(alias)}.tenant_id = ${query.tenantId} AND ${sql.raw(alias)}.company_id = ${query.companyId}`;
  const moved = (origins: readonly CmvOrigin[]): SQL => sql`${own('m')} AND m.location_id IS NOT NULL AND m.movement_type = ANY(${textArray(allTypes(origins))})`;
  const cost = (from: SQL): SQL => sql`COALESCE((SELECT -pg_catalog.sum(m.value_cents) FROM ${from}), 0)`;
  const days = sql`BETWEEN ${query.from}::date AND ${query.to}::date`;
  const [row] = await rowsOf(tx, sql`
    SELECT (${cost(sql`public.sales_documents AS s JOIN public.inventory_stock_movements AS m ON m.origin_kind = 'venda' AND m.origin_id = s.id::text
                       WHERE ${own('s')} AND s.kind = 'venda' AND s.issue_date ${days} AND ${moved(['venda'])}`)}
          + ${cost(sql`public.sales_documents AS s JOIN public.inventory_stock_movements AS m ON m.origin_kind = 'ordem_servico' AND m.origin_id = s.service_order_id::text
                       WHERE ${own('s')} AND s.kind = 'venda' AND s.status = 'confirmada' AND s.deleted_at IS NULL AND s.issue_date ${days} AND ${moved(['ordem_servico'])}`)}
          + ${cost(sql`public.pos_sales AS p JOIN public.inventory_stock_movements AS m ON m.sale_id = p.id
                       WHERE ${own('p')} AND p.business_date ${days} AND ${moved(['pdv'])}`)}
          + ${cost(sql`(SELECT m.value_cents, m.movement_type = ANY(${textArray(allTypes(['pdv']))}) AS till, m.sale_id, m.movement_type = ANY(${textArray(allTypes(['ordem_servico']))}) AS workshop,
                               CASE WHEN m.origin_kind IN ('venda', 'ordem_servico') AND m.origin_id ~ ${UUID_TEXT} THEN m.origin_id::uuid END AS origin
                          FROM public.inventory_stock_movements AS m WHERE ${moved(CMV_ORIGINS)} AND m.created_at >= ${query.start} AND m.created_at < ${query.end} OFFSET 0) AS m
                       LEFT JOIN public.sales_documents AS s ON NOT m.till AND NOT m.workshop AND s.id = m.origin AND ${own('s')} AND s.kind = 'venda'
                       LEFT JOIN public.service_orders AS o ON m.workshop AND o.id = m.origin AND ${own('o')}
                       LEFT JOIN public.pos_sales AS p ON m.till AND p.id = m.sale_id AND ${own('p')}
                       WHERE s.id IS NULL AND o.id IS NULL AND p.id IS NULL`)})::text AS cents`);
  return centsOf(row?.cents ?? '0');
}
